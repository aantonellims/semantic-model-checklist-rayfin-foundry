import { beforeEach, describe, expect, it } from 'vitest';
import type { ImproveContext } from '@/improve-data';
import { dropUnsavedDraft, forgetAllDrafts, keepUnsavedDraft, unsavedDraft } from '@/improve/context-draft';

const draft = (business: string): ImproveContext => ({ consumption: 'both', stability: 'unknown', business });

beforeEach(() => forgetAllDrafts());

describe('keeping what was typed in step 1 and not saved', () => {
  it('has nothing to give back until something was kept', () => {
    expect(unsavedDraft('run-1')).toBeUndefined();
  });

  it('gives back the latest draft of the review, as often as it is asked for', () => {
    keepUnsavedDraft('run-1', draft('Retail.'));
    keepUnsavedDraft('run-1', draft('Retail sales.'));
    expect(unsavedDraft('run-1')).toEqual(draft('Retail sales.'));
    expect(unsavedDraft('run-1')).toEqual(draft('Retail sales.'));
  });

  it('lets go of it when the review drops it, for instance because it was saved', () => {
    keepUnsavedDraft('run-1', draft('Retail.'));
    dropUnsavedDraft('run-1');
    expect(unsavedDraft('run-1')).toBeUndefined();
  });

  it('never shows the draft of one review to another, and lets it go when another review asks', () => {
    keepUnsavedDraft('run-1', draft('Retail.'));
    expect(unsavedDraft('run-2')).toBeUndefined();
    expect(unsavedDraft('run-1')).toBeUndefined();
  });

  it('does not drop the draft of a review when another review drops its own', () => {
    keepUnsavedDraft('run-1', draft('Retail.'));
    dropUnsavedDraft('run-2');
    expect(unsavedDraft('run-1')).toEqual(draft('Retail.'));
  });

  it('holds one draft at a time: keeping one for another review replaces the earlier one', () => {
    keepUnsavedDraft('run-1', draft('Retail.'));
    keepUnsavedDraft('run-2', draft('Budget.'));
    expect(unsavedDraft('run-2')).toEqual(draft('Budget.'));
    expect(unsavedDraft('run-1')).toBeUndefined();
  });
});
