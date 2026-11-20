import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CheckSection } from '@/CheckSection';
import type { Finding, Section } from '@/review-data';
import { SectionNav } from '@/SectionNav';
import { assessedIn, sectionAnchor, shortTitle } from '@/sections';

const sections: Section[] = [
  { id: 's1', title: 'Semantic Model Optimization', scope: 'model', items: [{ id: 'i01', text: 'Use a star schema', critical: true }, { id: 'i02', text: 'Fix data types', critical: false }] },
  { id: 's9', title: 'AI Readiness', scope: 'model', items: [{ id: 'i78', text: 'Instance value indexing can work: the Q&A setting is on', critical: true }] },
  { id: 's5', title: 'AI Data Schema (Prep for AI > Simplify data schema)', scope: 'model', items: [{ id: 'i16', text: 'Prefer a focused schema', critical: false }] },
];
const result = (itemId: string, status: string): Finding => ({ itemId, status, headline: `Finding for ${itemId}`, evidence: '', recommendation: '', fixable: false });

function sectionCards(results: Finding[] = []) {
  return sections.map((section) => (
    <CheckSection key={section.id} section={section} results={results} selected={new Set()} signoffs={{}} unverified={new Set()} pending={new Set()}
      busy={false} staleInputs={false} canRun onSelect={vi.fn()} onOpen={vi.fn()} onRun={vi.fn()} onSignoff={vi.fn()} />
  ));
}

let scrollYBefore: PropertyDescriptor | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'matchMedia');
  if (scrollYBefore) Object.defineProperty(window, 'scrollY', scrollYBefore);
  scrollYBefore = undefined;
});

describe('the verdict of a check that counted what is already in place', () => {
  const progress = { parts: [{ what: 'tables', done: 12, of: 13 }], percent: 92, earns: 92 };

  it('shows how far along a warning or a failure is next to the verdict, and nothing next to a pass or a check that counted nothing', () => {
    const results: Finding[] = [{ ...result('i01', 'warn'), progress }, { ...result('i02', 'fail'), progress: { parts: [{ what: 'columns', done: 1, of: 4 }], percent: 25, earns: 25 } }, { ...result('i78', 'pass'), progress }, result('i16', 'warn')];
    render(<>{sectionCards(results)}</>);
    expect(screen.getByText('92 % in place')).toHaveAttribute('title', 'In place: tables 12 of 13. This check earns 92 % of its points.');
    expect(screen.getByText('25 % in place')).toHaveAttribute('title', 'In place: columns 1 of 4. This check earns 25 % of its points.');
    expect(screen.getAllByText(/% in place$/)).toHaveLength(2);
    expect(screen.getByRole('row', { name: /Use a star schema/ })).toHaveTextContent('92 % in place');
    expect(screen.getByRole('row', { name: /Instance value indexing/ })).not.toHaveTextContent('in place');
    expect(screen.getByRole('row', { name: /Prefer a focused schema/ })).not.toHaveTextContent('in place');
  });
});

describe('the jump bar over the checklist', () => {
  it('has one chip per section, in page order, with how many of its checks have a verdict', () => {
    render(<SectionNav sections={sections} results={[result('i01', 'pass'), result('i78', 'fail')]} />);
    const chips = within(screen.getByRole('navigation', { name: 'Checklist sections' })).getAllByRole('button');
    expect(chips.map((chip) => chip.getAttribute('aria-label'))).toEqual([
      'Semantic Model Optimization: 1 of 2 assessed',
      'AI Readiness: 1 of 1 assessed',
      'AI Data Schema (Prep for AI > Simplify data schema): 0 of 1 assessed',
    ]);
    expect(chips.map((chip) => chip.textContent)).toEqual(['Semantic Model Optimization1/2', 'AI Readiness1/1', 'AI Data Schema0/1']);
  });

  it('does not count a check that could not finish, as the sections themselves do not', () => {
    const results = [result('i01', 'pass'), result('i02', 'error')];
    expect(assessedIn(sections[0], results)).toBe(1);
    render(<><SectionNav sections={sections} results={results} />{sectionCards(results)}</>);
    expect(screen.getByRole('button', { name: 'Semantic Model Optimization: 1 of 2 assessed' })).toBeVisible();
    expect(screen.getByText('1 of 2 assessed')).toBeVisible();
  });

  it('shortens a title with a parenthesis on the chip and keeps the whole title as its tooltip', () => {
    expect(shortTitle('AI Data Schema (Prep for AI > Simplify data schema)')).toBe('AI Data Schema');
    expect(shortTitle('Question-to-DAX Validation (run by the agent)')).toBe('Question-to-DAX Validation');
    expect(shortTitle('AI Readiness')).toBe('AI Readiness');
    render(<SectionNav sections={sections} results={[]} />);
    expect(screen.getByTitle('AI Data Schema (Prep for AI > Simplify data schema)')).toHaveTextContent('AI Data Schema');
  });

  it('is not shown for a single section, where there is nowhere to jump to', () => {
    render(<SectionNav sections={sections.slice(0, 1)} results={[]} />);
    expect(screen.queryByRole('navigation', { name: 'Checklist sections' })).toBeNull();
  });

  it('marks a section whose checks all have a verdict', () => {
    render(<SectionNav sections={sections} results={[result('i78', 'warn')]} />);
    expect(screen.getByRole('button', { name: 'AI Readiness: 1 of 1 assessed' })).toHaveClass('bg-emerald-50');
    expect(screen.getByRole('button', { name: 'Semantic Model Optimization: 0 of 2 assessed' })).not.toHaveClass('bg-emerald-50');
  });

  it('gives every section card the id its chip targets', () => {
    const { container } = render(<>{sectionCards()}</>);
    for (const section of sections) expect(container.querySelector(`section#${sectionAnchor(section)}`)).not.toBeNull();
  });

  it('scrolls the app to the section that was chosen and moves the focus to its title', () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    scrollYBefore = Object.getOwnPropertyDescriptor(window, 'scrollY');
    Object.defineProperty(window, 'scrollY', { value: 300, configurable: true });
    const { container } = render(<><SectionNav sections={sections} results={[]} />{sectionCards()}</>);
    const target = container.querySelector(`section#${sectionAnchor(sections[1])}`)!;
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ top: 700 } as DOMRect);

    fireEvent.click(screen.getByRole('button', { name: 'AI Readiness: 0 of 1 assessed' }));

    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith({ top: 700 + 300 - 16, behavior: 'smooth' });
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'AI Readiness', level: 2 }));
  });

  it('never scrolls above the top of the page', () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    const { container } = render(<><SectionNav sections={sections} results={[]} />{sectionCards()}</>);
    vi.spyOn(container.querySelector(`section#${sectionAnchor(sections[0])}`)!, 'getBoundingClientRect').mockReturnValue({ top: 4 } as DOMRect);
    fireEvent.click(screen.getByRole('button', { name: 'Semantic Model Optimization: 0 of 2 assessed' }));
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
  });

  it('scrolls without animation for people who ask their system for less motion', () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    Object.defineProperty(window, 'matchMedia', { value: vi.fn().mockReturnValue({ matches: true }), configurable: true });
    render(<><SectionNav sections={sections} results={[]} />{sectionCards()}</>);
    fireEvent.click(screen.getByRole('button', { name: 'AI Readiness: 0 of 1 assessed' }));
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'auto' }));
  });

  it('does nothing when the section it names is not on the page', () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    render(<SectionNav sections={sections} results={[]} />);
    fireEvent.click(screen.getByRole('button', { name: 'AI Readiness: 0 of 1 assessed' }));
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
