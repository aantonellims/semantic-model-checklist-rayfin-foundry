import { CircleAlert, ExternalLink } from 'lucide-react';
import { settingsUrlOf } from '@/improve-data';
import type { DataState } from '@/review-data';

/**
 * Said when the model held no data the last time the app asked: a model that was published and never refreshed has empty tables, so the checks that judge the
 * values of its measures, and an evaluation, would judge those instead of the model. The checks that read the definition are not affected. It says what to do,
 * and links to the model's page in Fabric, where Refresh now is.
 */
export function NoDataNotice({ state, modelName, modelUrl, where }: { state: DataState; modelName: string; modelUrl: string; where: 'review' | 'evaluate' }) {
  const page = settingsUrlOf(modelUrl);
  const cause = state.state === 'unprocessed'
    ? `Power BI says that its table ${state.table ? `'${state.table}' ` : ''}needs to be recalculated or refreshed: the model has not been refreshed since it was published or changed.`
    : state.facts
      ? `Power BI counted no rows in its fact tables (${state.facts}): its other tables hold rows, but every question about the business would return no value until the sources of those tables hold data and the model is refreshed.`
      : 'Power BI counted no rows in any of its tables: the model was probably never refreshed after it was published, or its sources hold no data.';
  const effect = where === 'review'
    ? 'The checks that read the definition (names, descriptions, relationships, DAX patterns, Prep for AI) run as usual. The checks that need its data (the values of the measures, the best practice rules, the date table, the speed and the memory) are not run until the model holds data, so they cannot call correct measures wrong.'
    : 'The questions of an evaluation are answered with the values the model returns, so an evaluation now would only measure the empty tables.';
  const next = where === 'review'
    ? 'Refresh the model in Fabric, then select Retry failed checks.'
    : 'Refresh the model in Fabric, then select Retry failed checks on the Review page before you evaluate it.';
  return (
    <section role="status" aria-label="The model holds no data" className="flex items-start gap-3 rounded-2xl border border-amber-300 bg-amber-50 px-5 py-4 text-sm text-amber-950">
      <CircleAlert className="mt-0.5 size-5 shrink-0 text-amber-600" aria-hidden />
      <div className="min-w-0 flex-1 space-y-1.5">
        <p className="font-semibold">{modelName} holds no data yet</p>
        <p>{cause} {effect}</p>
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span><strong className="font-semibold">What to do:</strong> {next}</span>
          {page && <a className="inline-flex items-center gap-1 font-medium text-amber-900 underline underline-offset-2" href={page} target="_blank" rel="noopener noreferrer">Open the model in Fabric<ExternalLink className="size-3.5" aria-hidden /></a>}
        </p>
      </div>
    </section>
  );
}
