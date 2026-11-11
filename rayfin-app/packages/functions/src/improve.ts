import type { StoreContext } from './store.js';

const pending = (name: string): never => { throw new Error(`${name} is not available yet.`); };

export async function improveState(_ctx: StoreContext, _runId: string): Promise<string> { return pending('improveState'); }
export async function improveSaveContext(_ctx: StoreContext, _runId: string, _context: string): Promise<string> { return pending('improveSaveContext'); }
export async function improvePropose(_ctx: StoreContext, _runId: string, _itemId: string): Promise<string> { return pending('improvePropose'); }
export async function improveDiscard(_ctx: StoreContext, _runId: string, _proposalId: string): Promise<string> { return pending('improveDiscard'); }
export async function improveExport(_ctx: StoreContext, _runId: string, _proposalIds: string[], _userToken: string): Promise<string> { return pending('improveExport'); }
export async function improveBackup(_ctx: StoreContext, _runId: string, _userToken: string): Promise<string> { return pending('improveBackup'); }
export async function improveBackupZip(_ctx: StoreContext, _runId: string, _backupId: string): Promise<string> { return pending('improveBackupZip'); }
export async function improveApply(_ctx: StoreContext, _runId: string, _proposalIds: string[], _confirm: string, _userToken: string): Promise<string> { return pending('improveApply'); }
export async function improveAdvance(_ctx: StoreContext, _runId: string, _operationId: string, _userToken: string): Promise<string> { return pending('improveAdvance'); }
export async function improveRestore(_ctx: StoreContext, _runId: string, _backupId: string, _confirm: string, _userToken: string): Promise<string> { return pending('improveRestore'); }
export async function improveReload(_ctx: StoreContext, _runId: string, _userToken: string): Promise<string> { return pending('improveReload'); }
