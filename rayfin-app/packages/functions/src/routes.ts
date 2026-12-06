import { canFixInDefinition } from './core/fixContracts.js';

/** Where the change a finding asks for has to be made, which decides who can make it. */
export type Route = 'agent-editable' | 'user-config' | 'desktop-config' | 'data-agent' | 'service-only' | 'process';

export const ROUTES: readonly Route[] = ['agent-editable', 'user-config', 'desktop-config', 'data-agent', 'service-only', 'process'];

export const ROUTE_LABELS: Record<Route, string> = {
  'agent-editable': 'The app can fix',
  'user-config': 'You configure in Prep data for AI',
  'desktop-config': 'You configure in Power BI Desktop',
  'data-agent': 'Data Agent setting',
  'service-only': 'Power BI service only',
  process: 'Process',
};

/**
 * Where the person pastes or types the draft of a route the app drafts for, as its label names it: every text about a check of that route (the note to the
 * agent, the coverage table, the draft rules) names the same place, and a test holds them to it. Synonyms are typed in Power BI Desktop (the Synonyms box of
 * the Properties pane in Model view, or Q&A setup): Microsoft Learn's Prep data for AI page lists only the AI data schema, verified answers and AI instructions.
 */
export const ROUTE_PLACES: Readonly<Partial<Record<Route, string>>> = {
  'user-config': 'Prep data for AI', 'desktop-config': 'Power BI Desktop', 'data-agent': 'Data Agent',
};

/** Findings that ask the user to act. */
const ACTIONABLE = new Set(['warn', 'fail', 'manual']);

/** Items whose route does not depend on the range they sit in. */
const FIXED: Record<number, Route> = {
  4: 'process', 7: 'process', 10: 'desktop-config', 16: 'process', 22: 'data-agent', 29: 'process', 55: 'data-agent', 56: 'data-agent',
  78: 'service-only', 79: 'service-only',
};

function itemNumber(itemId: string): number {
  const match = /^i(\d{1,3})$/.exec(itemId);
  return match ? Number(match[1]) : 0;
}

/**
 * The route of a checklist item. Names, descriptions, summarization and measures are TOM metadata that a definition edit can change.
 * AI instructions, the AI data schema, verified answers and example prompts are configured by the user in Power BI's "Prep data for AI", synonyms in
 * Power BI Desktop (the Synonyms box of its Properties pane), and the Data Agent's own settings in the Data Agent: the app may only draft them.
 * A check whose fix is a definition change but which the agent judged not fixable that way is a process step, and so is a check
 * for which no definition change counts as a fix at all (see core/fixContracts.js): the agent's word is never enough.
 */
export function routeOf(itemId: string, fixable: boolean): Route {
  const n = itemNumber(itemId);
  if (FIXED[n]) return FIXED[n];
  const edit = fixable && canFixInDefinition(itemId);
  if (n >= 1 && n <= 15) return edit ? 'agent-editable' : 'process';
  if (n >= 17 && n <= 21) return 'user-config';
  if (n >= 23 && n <= 27) return 'user-config';
  if (n === 28) return edit ? 'agent-editable' : 'user-config';
  if (n >= 30 && n <= 38) return 'user-config';
  // The baseline test before AI instructions finds what Prep data for AI has to close: a Data Agent over a semantic model passes no instruction of its own to the DAX it writes.
  if (n === 40) return 'user-config';
  if (n >= 39 && n <= 44) return 'data-agent';
  if (n >= 45 && n <= 54) return 'process';
  if (n >= 57 && n <= 75) return edit ? 'agent-editable' : 'process';
  if (n === 76 || n === 77) return edit ? 'agent-editable' : 'user-config';
  return 'process';
}

/** A draft (paste-ready text) can be offered for a setting the user configures. */
export const isDraftable = (route: Route): boolean => route === 'user-config' || route === 'desktop-config' || route === 'data-agent';

/** The Improve page can propose a change for a definition edit that the agent found possible, and a draft for a user setting. */
export const isProposable = (route: Route, fixable: boolean): boolean => (route === 'agent-editable' && fixable) || isDraftable(route);

export interface RoutedFinding { route?: Route; draftable?: boolean }

/**
 * Adds the route to a finding that asks for action. `fixable` then means "a definition edit can make this change": a setting the
 * user configures is offered as a draft instead (`draftable`), whatever the agent recorded.
 */
export function withRoute<T extends { itemId: string; status: string; fixable: boolean }>(finding: T): T & RoutedFinding {
  if (!ACTIONABLE.has(finding.status)) return { ...finding, fixable: false };
  const route = routeOf(finding.itemId, finding.fixable);
  return { ...finding, route, fixable: finding.fixable && route === 'agent-editable', draftable: isDraftable(route) };
}
