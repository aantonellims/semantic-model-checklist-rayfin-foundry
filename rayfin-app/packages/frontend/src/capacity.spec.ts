import { describe, expect, it } from 'vitest';
import { CAPACITY_LIMIT_TEXT, CAPACITY_TAG, CapacityLimitError, QUERY_BLOCK_TAG, QUERY_BLOCK_TEXT, capacityProbeFrom, isCapacityLimit, isQueryBlock, refusalText } from '@/capacity';

describe('recognising a capacity that is over its limits', () => {
  it("knows Fabric's own words for it, in the shapes they arrive in", () => {
    for (const text of [
      "Unable to complete the action because your organization's Fabric compute capacity has exceeded its limits. Try again later.",
      "Unable to complete the action because your organizations Fabric capacity has exceeded its limits.",
      'The model could not be loaded: reaching capacity limits.',
      '{"error":{"code":"CapacityLimitExceeded","message":"The request was rejected."}}',
      'getDefinition failed: {"errorCode":"PFE_FABRIC_THROTTLED","message":"Dataset Workload failed to export the dataset."}',
      'Power BI MCP: Fabric compute capacity has exceeded its limits',
    ]) expect(isCapacityLimit(text), text).toBe(true);
  });

  it("knows the app's own words, so that a message that was already put into plain words is still known", () => {
    expect(isCapacityLimit(CAPACITY_LIMIT_TEXT)).toBe(true);
    expect(isCapacityLimit(CAPACITY_LIMIT_TEXT.slice(0, 80))).toBe(true);
    expect(isCapacityLimit(new CapacityLimitError(`Nothing was started. ${CAPACITY_LIMIT_TEXT}`))).toBe(true);
  });

  it('does not take a capacity that is paused, a query that failed or a model that is large for one that is over its limits', () => {
    for (const text of [
      'The Fabric capacity that hosts this model is paused or not reachable, so Fabric could not read the model.',
      'Premium capacity connection health issue',
      'The query exceeded the memory limit of the model.',
      'Column Capacity cannot be found; the workspace limits were not exceeded.',
      'Request timed out after 245000ms',
      '',
    ]) expect(isCapacityLimit(text), text).toBe(false);
    expect(isCapacityLimit(undefined)).toBe(false);
    expect(isCapacityLimit(42)).toBe(false);
  });
});

describe('recognising a block of the account by Power BI', () => {
  it('knows its words in the shapes they arrive in, and the words of the app, and takes nothing else for it', () => {
    for (const text of [
      'Streamable HTTP error: Error POSTing to endpoint: {"error":{"code":-32002,"message":"Request is blocked by the upstream service until: 11/20/2026 8:20:58 PM (UTC)","data":{"errorCode":"RequestBlocked"}}}',
      '{"errorCode":"RequestBlocked"}', QUERY_BLOCK_TEXT,
    ]) expect(isQueryBlock(text), text).toBe(true);
    expect(isQueryBlock(new Error(QUERY_BLOCK_TEXT))).toBe(true);
    for (const text of [CAPACITY_LIMIT_TEXT, 'Request timed out after 245000ms', 'The column Blocked was not found.', '']) expect(isQueryBlock(text), text).toBe(false);
    expect(isQueryBlock(undefined)).toBe(false);
    expect(isCapacityLimit(QUERY_BLOCK_TEXT)).toBe(false);
  });

  it('words the reason a question was not asked by the tag of the refusal, and has no words for any other tag', () => {
    expect(refusalText([QUERY_BLOCK_TAG])).toBe(QUERY_BLOCK_TEXT);
    expect(refusalText([CAPACITY_TAG])).toBe(CAPACITY_LIMIT_TEXT);
    expect(refusalText(['dax-error', QUERY_BLOCK_TAG])).toBe(QUERY_BLOCK_TEXT);
    expect(refusalText(['dax-error'])).toBeUndefined();
    expect(refusalText([])).toBeUndefined();
  });
});

describe('reading what the capacity probe answers', () => {
  it('reads each of its four answers, from an object or from the JSON the server sends', () => {
    expect(capacityProbeFrom({ state: 'ok', ms: 412 })).toEqual({ state: 'ok', ms: 412 });
    expect(capacityProbeFrom({ state: 'slow', ms: 21_000, reason: 'Power BI took a long time.' })).toEqual({ state: 'slow', ms: 21_000 });
    expect(capacityProbeFrom(JSON.stringify({ state: 'limited', ms: 4_100, reason: CAPACITY_LIMIT_TEXT }))).toEqual({ state: 'limited', ms: 4_100 });
    expect(capacityProbeFrom({ state: 'unknown', ms: 900 })).toEqual({ state: 'unknown', ms: 900 });
  });

  it('takes anything else for "unknown", never for a refusal', () => {
    expect(capacityProbeFrom({ state: 'LIMITED', ms: 5 })).toEqual({ state: 'unknown', ms: 5 });
    expect(capacityProbeFrom({ state: 'ok', ms: -3 })).toEqual({ state: 'ok', ms: 0 });
    expect(capacityProbeFrom({ state: 'ok', ms: Number.NaN })).toEqual({ state: 'ok', ms: 0 });
    expect(capacityProbeFrom({ state: 'ok' })).toEqual({ state: 'ok', ms: 0 });
    expect(capacityProbeFrom({})).toEqual({ state: 'unknown', ms: 0 });
    expect(capacityProbeFrom(null)).toEqual({ state: 'unknown', ms: 0 });
    expect(capacityProbeFrom([])).toEqual({ state: 'unknown', ms: 0 });
    expect(capacityProbeFrom(7)).toEqual({ state: 'unknown', ms: 0 });
  });

  it('raises a text that is not JSON, which the page treats as a probe that could not be made', () => {
    expect(() => capacityProbeFrom('<html>Bad gateway</html>')).toThrow();
  });
});
