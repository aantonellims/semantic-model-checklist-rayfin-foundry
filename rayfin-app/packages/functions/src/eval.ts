import type { StoreContext } from './store.js';

const pending = (name: string): never => { throw new Error(`${name} is not available yet.`); };

export async function evalState(_ctx: StoreContext, _runId: string): Promise<string> { return pending('evalState'); }
export async function evalGenerate(_ctx: StoreContext, _runId: string, _batch: number, _context: string, _userToken: string): Promise<string> { return pending('evalGenerate'); }
export async function evalSaveQuestions(_ctx: StoreContext, _runId: string, _questions: string, _userToken: string): Promise<string> { return pending('evalSaveQuestions'); }
export async function evalStartRun(_ctx: StoreContext, _runId: string, _userToken: string): Promise<string> { return pending('evalStartRun'); }
export async function evalRunQuestion(_ctx: StoreContext, _runId: string, _evalRunId: string, _questionId: string, _userToken: string): Promise<string> { return pending('evalRunQuestion'); }
export async function evalFinishRun(_ctx: StoreContext, _runId: string, _evalRunId: string): Promise<string> { return pending('evalFinishRun'); }
export async function evalAcknowledge(_ctx: StoreContext, _runId: string, _evalRunId: string, _userToken: string): Promise<string> { return pending('evalAcknowledge'); }
export async function evalExport(_ctx: StoreContext, _runId: string, _evalRunId: string, _format: string): Promise<string> { return pending('evalExport'); }
export async function evalDelete(_ctx: StoreContext, _runId: string): Promise<string> { return pending('evalDelete'); }
