import { describe, it, expect, beforeAll } from 'vitest';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
let js, body;
beforeAll(async () => {
  const result = await build({ entryPoints: ['assets/backups.js'], bundle: true, platform: 'browser', format: 'iife', write: false });
  js = result.outputFiles[0].text;
  body = (await readFile('src/backup-ui.ts', 'utf8')).match(/const body = `([\s\S]*?)`;/)[1];
});
function open() {
  const dom = new JSDOM('<!DOCTYPE html><body>' + body + '</body>', { runScripts: 'outside-only', url: 'https://example.test/' });
  const w = dom.window, events = [];
  w.acquireVsCodeApi = () => ({ postMessage: (m) => events.push(m) });
  w.eval(js);
  return { w, d: w.document, events, send: (data) => w.dispatchEvent(new w.MessageEvent('message', { data })) };
}
const entry = (key, root, project, extras = {}) => ({ key, root, project, kind:'git', site:'https://www.overleaf.com', time: 1730000000000,
  size:1024, files:[{local:'reference.bib', remote:'reference.bib'}], operation:'写前备份', pinned:false, ...extras });
describe('备份管理界面', () => {
  it('文件备份只展示元信息，待核验项不允许恢复或删除', () => {
    const x = open();
    const a = {id:'one', kind:'browser', site:'https://www.overleaf.com', projectId:'p1', root:'/one',
      local:'/one/图.png',remote:'图.png',direction:'upload',time:1730000000000,size:100,revision:'rev'};
    const b = {...a,id:'two',remote:'其他.pdf',protectedReason:'传输结果待核验'};
    x.send({kind:'model',entries:[],assetEntries:[a,b],root:'/one',project:'p1',settings:{enabled:false,days:90,keep:30}});
    expect(x.d.querySelector('#assetEntries').textContent).toContain('图.png');
    expect(x.d.querySelector('#assetEntries pre')).toBeNull();
    const cards = x.d.querySelectorAll('#assetEntries .backup');
    expect([...cards[1].querySelectorAll('button')].find(e => e.textContent === '恢复原位置').disabled).toBe(true);
    expect([...cards[1].querySelectorAll('button')].find(e => e.textContent === '删除').disabled).toBe(true);
    [...cards[0].querySelectorAll('button')].find(e => e.textContent === '另存为…').click();
    expect(x.events.at(-1)).toMatchObject({kind:'assetExport',id:'one'});
    [...cards[0].querySelectorAll('button')].find(e => e.textContent === '恢复原位置').click();
    expect(x.events.at(-1)).toMatchObject({kind:'assetRestore',id:'one'});
    x.d.querySelector('#assetSelect').click(); x.d.querySelector('#assetDelete').click();
    expect(x.events.at(-1)).toMatchObject({kind:'assetDelete',entries:[{id:'one',revision:'rev'}]});
    x.w.close();
  });
  it('文件备份遵循项目和搜索筛选，隐藏项不会继续保留选择', () => {
    const x = open();
    const a = {id:'one', kind:'browser', site:'https://www.overleaf.com', projectId:'p1', root:'/one',
      local:'/one/图.png',remote:'图.png',direction:'upload',time:1730000000000,size:100,revision:'rev'};
    const b = {...a,id:'two',root:'/two',projectId:'p2',remote:'其他.pdf'};
    x.send({kind:'model',entries:[],assetEntries:[a,b],root:'/one',project:'p1',settings:{enabled:false,days:90,keep:30}});
    expect(x.d.querySelectorAll('#assetEntries .backup')).toHaveLength(1);
    expect(x.d.querySelector('#statsCount').textContent).toBe('2');
    x.d.querySelector('#assetSelect').click();
    x.d.querySelector('#search').value = '其他'; x.d.querySelector('#search').dispatchEvent(new x.w.Event('input'));
    x.d.querySelector('#assetDelete').click();
    expect(x.events.at(-1)).toMatchObject({kind:'assetDelete',entries:[]});
    x.d.querySelector('#scope').value = 'all'; x.d.querySelector('#scope').dispatchEvent(new x.w.Event('change'));
    expect(x.d.querySelector('#assetEntries').textContent).toContain('其他.pdf');
    x.w.close();
  });
  it('默认只展示当前项目并按类型和名称筛选，正文按需展示', () => {
    const x = open(), items = [entry('one','/one','p1'), entry('two','/one','p2'), entry('three','/two','p3', {kind:'browser'})];
    x.send({kind:'model', entries:items, root:'/one', project:'p1', settings:{enabled:false, days:90, keep:30}});
    expect(x.d.querySelectorAll('.backup')).toHaveLength(1);
    expect(x.d.querySelector('pre')).toBeNull();
    x.d.querySelector('#scope').value='all'; x.d.querySelector('#scope').dispatchEvent(new x.w.Event('change'));
    expect(x.d.querySelectorAll('.backup')).toHaveLength(3);
    x.d.querySelector('#kind').value='browser'; x.d.querySelector('#kind').dispatchEvent(new x.w.Event('change'));
    expect(x.d.querySelectorAll('.backup')).toHaveLength(1);
    [...x.d.querySelectorAll('.backup button')].find(b=>b.textContent==='查看原文').click();
    expect(x.events.at(-1)).toMatchObject({kind:'detail', key:'three'});
    x.send({kind:'detail', entry:{key:'three',files:[{local:'reference.bib',remote:'reference.bib',beforeLocal:'本地原文',beforeRemote:'网页原文',target:'合并结果'}]}});
    expect(x.d.querySelector('pre').textContent).toBe('本地原文');
    x.d.querySelector('.contents select').value='remote'; x.d.querySelector('.contents select').dispatchEvent(new x.w.Event('change'));
    expect(x.d.querySelector('pre').textContent).toBe('网页原文');
    [...x.d.querySelectorAll('.contents button')].find(b=>b.textContent==='审阅并恢复').click();
    expect(x.events.at(-1)).toMatchObject({kind:'restore', key:'three', index:0, source:'remote'});
    x.w.close();
  });
  it('保留和待核验记录不能被勾选，清理请求带筛选结果和规则', () => {
    const x = open();
    x.send({kind:'model', entries:[entry('one','/one','p1'),entry('two','/one','p1',{pinned:true}),entry('three','/one','p1',{protectedReason:'待核验'})], root:'/one', project:'p1', settings:{enabled:false,days:90,keep:30}});
    x.d.querySelector('#selectVisible').click();
    expect(x.d.querySelectorAll('.backup input:checked')).toHaveLength(1);
    x.d.querySelector('#deleteSelected').click();
    expect(x.events.at(-1)).toMatchObject({kind:'plan',keys:['one']});
    x.d.querySelector('#cleanKeep').click();
    expect(x.events.at(-1)).toMatchObject({kind:'planKeep',keys:['one','two','three'],keep:30});
    x.d.querySelector('#auto').checked=true; x.d.querySelector('#saveSettings').click();
    expect(x.events.at(-1)).toMatchObject({kind:'settings',enabled:true,days:90,keep:30});
    x.w.close();
  });
  it('筛选变化清除隐藏勾选，删除预览清单及正文缓存随清理结束消失', () => {
    const x = open(), items = [entry('one','/one','p1'), entry('two','/one','p1',{site:'https://latex.example.com',operation:'推送网页'})];
    x.send({kind:'model',entries:items,root:'/one',project:'p1',settings:{enabled:false,days:90,keep:30}});
    x.d.querySelector('#selectVisible').click();
    expect(x.d.querySelectorAll('.backup input:checked')).toHaveLength(2);
    x.d.querySelector('#site').value='https://latex.example.com'; x.d.querySelector('#site').dispatchEvent(new x.w.Event('change'));
    x.d.querySelector('#deleteSelected').click();
    expect(x.events.at(-1)).toMatchObject({kind:'plan',keys:['two']});
    const request = x.events.at(-1).request;
    x.send({kind:'detail',entry:{key:'two',files:[{local:'r.bib',remote:'r.bib',beforeLocal:'私密备份',beforeRemote:'remote',target:'target'}]}});
    x.send({kind:'cleanupPreview',request,items:['p1 · r.bib'],bytes:1024,blocked:1});
    expect(x.d.querySelector('#cleanupList').textContent).toContain('r.bib');
    expect(x.d.querySelector('#cleanupSummary').textContent).toContain('1 份受保护');
    x.d.querySelector('#confirmCleanup').click();
    expect(x.events.at(-1).kind).toBe('confirmPlan');
    x.send({kind:'cleanupDone',keys:['two']});
    expect(x.d.querySelector('#cleanupPreview').hidden).toBe(true);
    expect(x.d.querySelector('pre')).toBeNull();
    x.send({kind:'model',entries:[items[0]],root:'/one',project:'p1',settings:{enabled:false,days:90,keep:30}});
    x.d.querySelector('#site').value=''; x.d.querySelector('#site').dispatchEvent(new x.w.Event('change'));
    expect(x.d.body.textContent).not.toContain('私密备份');
    x.w.close();
  });
  it('长列表按需显示，清理仅使用已显示的备份', () => {
    const x = open(), items = Array.from({length: 120}, (_,i) => entry('key-'+i,'/one','p1'));
    x.send({kind:'model',entries:items,root:'/one',project:'p1',settings:{enabled:false,days:90,keep:30}});
    expect(x.d.querySelectorAll('.backup')).toHaveLength(50);
    x.d.querySelector('#cleanKeep').click();
    expect(x.events.at(-1).keys).toHaveLength(50);
    x.d.querySelector('#showMore').click();
    expect(x.d.querySelectorAll('.backup')).toHaveLength(100);
    x.d.querySelector('#selectVisible').click(); x.d.querySelector('#deleteSelected').click();
    expect(x.events.at(-1).keys).toHaveLength(100);
    x.w.close();
  });
  it('快速改变筛选后，旧清理预览不会重新出现', () => {
    const x = open();
    x.send({kind:'model',entries:[entry('one','/one','p1')],root:'/one',project:'p1',settings:{enabled:false,days:90,keep:30}});
    x.d.querySelector('#selectVisible').click(); x.d.querySelector('#deleteSelected').click();
    const request = x.events.at(-1).request;
    x.d.querySelector('#search').value = 'other'; x.d.querySelector('#search').dispatchEvent(new x.w.Event('input'));
    x.send({kind:'cleanupPreview',request,items:['过期'],bytes:1,blocked:0});
    expect(x.d.querySelector('#cleanupPreview').hidden).toBe(true);
    expect(x.d.querySelector('#cleanupList').textContent).not.toContain('过期');
    x.w.close();
  });
  it('另存为默认文件名始终带备份时间后缀', async () => {
    const result = await build({ entryPoints:['src/backup-ui.ts'],bundle:true,write:false,platform:'node',format:'cjs',
      plugins:[{name:'vscode-stub',setup(builder){
        builder.onResolve({filter:/^vscode$/},()=>({path:'vscode',namespace:'stub'}));
        builder.onLoad({filter:/.*/,namespace:'stub'},()=>({contents:'module.exports={}',loader:'js'}));
      }}] });
    const m = { exports:{} };
    new Function('module','exports','require',result.outputFiles[0].text)(m,m.exports,createRequire(import.meta.url));
    expect(m.exports.backupExportName('chapters/main.tex',1730000000000)).toBe('main.tex.backup-20241027-033320000');
    expect(m.exports.backupExportName('main.tex',1730000000000)).not.toBe('main.tex');
  });
});
