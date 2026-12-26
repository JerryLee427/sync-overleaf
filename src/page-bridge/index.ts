import { createPageBridgeController, type PageBridgeOptions } from './controller';
export type { PageBridgeOptions } from './controller';
export { validateTextChanges } from './controller';
/** Production MAIN entry. Fixture providers are deliberately not accepted. */
export function installPageBridge(options: PageBridgeOptions) { return createPageBridgeController(options); }
export type PageBridge = ReturnType<typeof installPageBridge>;
