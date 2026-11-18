import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ROUTES } from '@/review-data';
import { RouteBadge } from '@/RouteBadge';
import { ROUTE_TONES } from '@/status-tones';

const LABELS = {
  'agent-editable': 'App can fix',
  'user-config': 'You configure in Prep data for AI',
  'data-agent': 'Data Agent setting',
  'service-only': 'Power BI service only',
  process: 'Process',
} as const;

describe('the route badge', () => {
  it.each(ROUTES)('names the %s route in words and explains it in a tooltip', (route) => {
    render(<RouteBadge route={route} />);
    const badge = screen.getByText(LABELS[route]);
    expect(badge).toBeVisible();
    expect(badge).toHaveAttribute('title', ROUTE_TONES[route].hint);
    expect(badge.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('is named by its words alone, so a screen reader hears "App can fix" and nothing else', () => {
    const { container } = render(<RouteBadge route="agent-editable" />);
    expect(container.textContent).toBe('App can fix');
  });

  it('has a plain-language explanation for every route, each ending as a sentence', () => {
    for (const route of ROUTES) {
      const { hint } = ROUTE_TONES[route];
      expect(hint.length).toBeGreaterThan(40);
      expect(hint).toMatch(/\.$/);
    }
  });

  it('keeps clear of the verdict colours, so a route is never read as a verdict', () => {
    const verdict = /emerald|amber|rose|sky/;
    for (const route of ROUTES) expect(ROUTE_TONES[route].badge).not.toMatch(verdict);
  });

  it('gives each route its own look', () => {
    const looks = ROUTES.map((route) => ROUTE_TONES[route].badge);
    expect(new Set(looks).size).toBe(ROUTES.length);
    const icons = ROUTES.map((route) => ROUTE_TONES[route].icon);
    expect(new Set(icons).size).toBe(ROUTES.length);
  });
});
