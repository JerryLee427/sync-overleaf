import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile, readdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import * as childProcess from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(new URL('../../vscode/package.json', import.meta.url));
const { unzipSync } = require('fflate');
const { JSDOM } = require('jsdom');
const version = require('./package.json').version;
const noop = () => {};
const disposable = () => ({ dispose: noop });
const fixtureEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GIT_|VSCODE_GIT_|SSH_ASKPASS)/i.test(key))),
  GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/false', SSH_ASKPASS: '/usr/bin/false',
});
async function until(predicate, label) {
  for (let i = 0; i < 600; i++) { if (await predicate()) return; await delay(20); }
  assert.fail('Timed out: ' + label);
}
function click(root, label) {
  const element = [...root.querySelectorAll('button')].find(b => b.textContent === label);
  assert.ok(element, `missing button: ${label}`); element.click();
}

// Actual packaged extension host and webviews, with only the VS Code boundary mocked.
// All Git transport is redirected to a fresh bare repository in the temp directory.
test('packaged Git merge restores one backup line, verifies both copies, and protects cleanup', { timeout: 30000 }, async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'overleaf-packaged-backup-')));
  const bare = join(temp, 'remote.git'), collaborator = join(temp, 'collaborator');
  const root = join(temp, 'paper'), home = join(temp, 'storage');
  const project = 'abcdef012345abcdef012345', pairId = randomUUID();
  const git = (cwd, ...args) => childProcess.execFileSync('git', [
    '-c', 'user.email=test@localhost', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false',
    '-c', 'core.hooksPath=/dev/null', ...args,
  ], { cwd, stdio: 'pipe', env: fixtureEnv() });
  const remote = () => git(temp, '--git-dir=' + bare, 'show', 'main:main.tex').toString();
  const history = async () => (await readdir(join(home, project, 'history')).catch(() => [])).filter(x => x.endsWith('.json'));
  const localText = 'intro\nLOCAL-FIRST\nLOCAL-SECOND\nend\n';
  const remoteText = 'intro\nREMOTE-FIRST\nREMOTE-SECOND\nend\n';
  const merged = 'intro\nLOCAL-FIRST\nREMOTE-SECOND\nend\n';
  let subscriptions = [];
  const panels = [];
  try {
    git(temp, 'init', '--bare', '-q', '-b', 'main', bare);
    git(temp, 'clone', '-q', bare, collaborator);
    await mkdir(root);
    await writeFile(join(collaborator, 'main.tex'), remoteText);
    git(collaborator, 'add', '--', 'main.tex'); git(collaborator, 'commit', '-qm', 'initial');
    git(collaborator, 'push', '-q', 'origin', 'main');
    await writeFile(join(root, 'main.tex'), localText);
    const data = JSON.stringify({version:1, project, root,
      pairs:[{id:pairId, local:'main.tex', cloud:'main.tex', base:'intro\nBASE-FIRST\nBASE-SECOND\nend\n'}],
      mode:'preview', minutes:1440, paused:false, needsAuth:true});
    await mkdir(join(home, project), {recursive:true});
    await writeFile(join(home, project, 'binding.json'), JSON.stringify({version:1,data,hash:createHash('sha256').update(data).digest('hex')}));

    const vsix = unzipSync(await readFile(`dist/overleaf-file-sync-${version}.vsix`));
    const payload = name => { const bytes = vsix['extension/dist/' + name]; assert.ok(bytes, name + ' absent from VSIX'); return Buffer.from(bytes).toString('utf8'); };
    const scripts = { 'overleafSync.review':payload('review.js'), 'overleafSync.backups':payload('backups.js') };
    const commands = new Map(), warnings = [], errors = [];
    let approve = true;
    const uri = o => ({...o, toString:() => o.scheme + ':' + o.path});
    const vscode = {
      ThemeColor: class {}, StatusBarAlignment:{Left:1}, OverviewRulerLane:{Right:1},
      ViewColumn:{Active:1}, ProgressLocation:{Notification:1}, EventEmitter:class {fire(){} dispose(){}},
      Uri:{from:uri, joinPath:(_, ...parts) => uri({scheme:'file',path:parts.join('/')})},
      languages:{registerCodeLensProvider:disposable},
      env:{clipboard:{readText:async()=>'',writeText:async()=>{}}},
      window:{
        createStatusBarItem:()=>({show:noop,hide:noop,dispose:noop}), createTextEditorDecorationType:disposable,
        registerWebviewViewProvider:disposable, visibleTextEditors:[], onDidChangeVisibleTextEditors:disposable,
        withProgress:async(_options, fn)=>fn({report:noop}),
        showQuickPick:async(items)=>items.includes('逐行审阅与合并') ? '逐行审阅与合并' : undefined,
        showWarningMessage:async(message, options, label)=>{ warnings.push({message,detail:options?.detail,label}); return approve ? label : undefined; },
        showErrorMessage:async(error)=>{errors.push(String(error));}, showInformationMessage:async()=>undefined,
        createWebviewPanel:(type)=>{
          assert.ok(scripts[type], 'unexpected webview '+type);
          let receive, onDispose, disposed=false;
          const entry={type,messages:[],outgoing:[],send:message=>receive(message)};
          const panel={webview:{cspSource:'test:',asWebviewUri:value=>value,
            onDidReceiveMessage:fn=>{receive=fn; return disposable();},
            postMessage:async(message)=>{entry.messages.push(message); if(entry.window) entry.window.dispatchEvent(new entry.window.MessageEvent('message',{data:message})); return true;},
            set html(html){
              const dom=new JSDOM(html,{runScripts:'outside-only',url:'https://localhost/'});
              const w=dom.window; entry.dom=dom; entry.window=w; entry.document=w.document;
              w.HTMLElement.prototype.scrollIntoView=noop; w.structuredClone=structuredClone;
              w.acquireVsCodeApi=()=>({postMessage:message=>{entry.outgoing.push(structuredClone(message)); receive(message);},setState:noop});
              w.eval(scripts[type]);
            }},
            onDidDispose:fn=>{onDispose=fn;},
            dispose:()=>{if(!disposed){disposed=true;entry.disposed=true;onDispose?.();entry.window?.close();}},
            reveal:noop};
          panels.push(entry); return panel;
        },
      },
      workspace:{textDocuments:[],workspaceFolders:[{uri:{scheme:'file',fsPath:root}}],isTrusted:true,
        onDidChangeTextDocument:disposable,onDidCloseTextDocument:disposable},
      commands:{registerCommand:(name,fn)=>{commands.set(name,fn);return disposable();},executeCommand:async(name)=>assert.fail('Unexpected command '+name)},
    };
    const mod={exports:{}};
    compileFunction(payload('extension.cjs'),['require','module','exports'])(name=>{
      if(name==='vscode') return vscode;
      if(name==='node:child_process') return {...childProcess,execFile:(command,args,options,callback)=>{
        assert.equal(command,'git');
        const redirected=args.map(arg=>{
          if(arg==='credential.helper=osxkeychain') return 'credential.helper=';
          if(/^(?:https?:|ssh:|git:)/i.test(arg)){assert.equal(arg,'https://git@git.overleaf.com/'+project);return bare;}
          return arg;
        });
        assert.ok(!redirected.includes('credential.helper=osxkeychain'));
        return childProcess.execFile(command,redirected,{...options,env:{...fixtureEnv(),LC_ALL:'C',
          GIT_AUTHOR_NAME:'Overleaf File Sync',GIT_COMMITTER_NAME:'Overleaf File Sync',
          GIT_AUTHOR_EMAIL:'sync@localhost',GIT_COMMITTER_EMAIL:'sync@localhost'}},callback);
      }};
      return require(name);
    },mod,mod.exports);
    const workspaceState = new Map([['overleafSync.binding', project]]);
    await mod.exports.activate({subscriptions,extensionUri:uri({scheme:'file',path:'/extension'}),
      workspaceState:{get:key=>workspaceState.get(key),update:async(key,value)=>{workspaceState.set(key,value);}},
      secrets:{get:async()=>undefined},globalStorageUri:{fsPath:home}});

    await commands.get('overleafSync.review')(pairId);
    await until(()=>panels.some(p=>p.type==='overleafSync.review' && p.document?.querySelectorAll('.compact-entry').length===2),'review two lines');
    let review=panels.findLast(p=>p.type==='overleafSync.review'), rows=review.document.querySelectorAll('.compact-entry');
    click(rows[0].querySelector('.local'),'取本地');
    rows=review.document.querySelectorAll('.compact-entry'); click(rows[1].querySelector('.remote'),'取网页');
    review.document.querySelector('#preview').click();
    assert.equal(review.document.querySelector('#result').textContent,merged);
    review.document.querySelector('#apply').click();
    await until(()=>review.disposed,'initial merge');
    assert.equal(remote(),merged); assert.equal(await readFile(join(root,'main.tex'),'utf8'),merged);
    assert.equal((await history()).length,1);

    await commands.get('overleafSync.backups')();
    const manager=panels.findLast(p=>p.type==='overleafSync.backups');
    await until(()=>manager.document.querySelectorAll('.backup').length===1,'backup listing');
    click(manager.document,'查看原文');
    await until(()=>manager.document.querySelector('.contents pre'),'backup detail');
    assert.equal(manager.document.querySelector('.contents pre').textContent,localText);
    click(manager.document,'审阅并恢复');
    for (let attempt = 0; attempt < 15 && panels.filter(p=>p.type==='overleafSync.review').length<2; attempt++) {
      await delay(100);
      if (manager.messages.at(-1)?.kind === 'notice' && /正在另一个任务/.test(manager.messages.at(-1).message))
        click(manager.document,'审阅并恢复');
    }
    await until(()=>panels.filter(p=>p.type==='overleafSync.review').length===2,'restore review');
    review=panels.findLast(p=>p.type==='overleafSync.review');
    await until(()=>review.messages.some(m=>m.kind==='init'),'restore initialized');
    const init=review.messages.find(m=>m.kind==='init');
    const changed=init.blocks.filter(b=>b.backup!==b.local);
    assert.equal(changed.length,1,'only one differing line in saved local version');
    assert.equal(changed[0].backup,'LOCAL-SECOND\n');
    // The candidate is preselected. Explicitly choose this single backed-up line.
    await until(()=>[...review.document.querySelectorAll('button')].some(b=>b.textContent==='取备份'),'backup choice');
    click(review.document,'取备份');
    review.document.querySelector('#preview').click();
    assert.equal(review.document.querySelector('#result').textContent,localText);
    review.document.querySelector('#apply').click();
    let seenErrors = 0;
    for (let attempt = 0; attempt < 30 && !review.disposed; attempt++) {
      await delay(100);
      const errorsNow = review.messages.filter(m=>m.kind==='error');
      if (errorsNow.length > seenErrors) {
        assert.match(errorsNow.at(-1).message, /正在另一个任务/);
        seenErrors = errorsNow.length;
        if (!review.document.querySelector('#apply').disabled) review.document.querySelector('#apply').click();
      }
    }
    await until(()=>review.disposed,'restoration');
    assert.equal(remote(),localText); assert.equal(await readFile(join(root,'main.tex'),'utf8'),localText);
    assert.equal((await history()).length,2,'restore creates a new backup');

    // Refresh the open management view, pin one record, and verify it cannot be selected.
    manager.send({kind:'ready'}); // deliver the same refresh a reopened panel sends
    await until(()=>manager.document.querySelectorAll('.backup').length===2,'two backups');
    click(manager.document.querySelector('.backup'),'标记保留');
    await until(()=>manager.document.querySelector('.backup .flag')?.textContent==='已标记保留','pinning');
    assert.equal(manager.document.querySelector('.backup input').disabled,true);
    manager.document.querySelector('#selectVisible').click();
    assert.equal(manager.document.querySelectorAll('.backup input:checked').length,1);
    manager.document.querySelector('#deleteSelected').click();
    await until(()=>!manager.document.querySelector('#cleanupPreview').hidden,'cleanup preview');
    assert.match(manager.document.querySelector('#cleanupSummary').textContent,/1 份/);
    manager.document.querySelector('#cancelCleanup').click();
    assert.equal((await history()).length,2,'cancelling preview does not delete');
    manager.document.querySelector('#deleteSelected').click();
    await until(()=>!manager.document.querySelector('#cleanupPreview').hidden,'cleanup preview again');
    approve=false; manager.document.querySelector('#confirmCleanup').click();
    await until(()=>manager.document.querySelector('#notice').textContent.includes('已取消'),'cancel confirmation');
    assert.equal((await history()).length,2,'declined confirmation does not delete');
    approve=true; manager.document.querySelector('#confirmCleanup').click();
    await until(async()=>(await history()).length===1,'confirmed cleanup');
    await until(()=>manager.document.querySelectorAll('.backup').length===1,'updated listing');
    assert.equal(manager.document.querySelector('.backup .flag')?.textContent,'已标记保留');
    assert.equal(remote(),localText); assert.equal(await readFile(join(root,'main.tex'),'utf8'),localText);
    assert.deepEqual(errors,[]);
  } finally {
    for(const sub of subscriptions.reverse()) sub?.dispose?.();
    for(const panel of panels) panel.window?.close();
    await rm(temp,{recursive:true,force:true});
  }
});
