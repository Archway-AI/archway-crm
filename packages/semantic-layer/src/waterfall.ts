export interface PipelineSnapshotRow {
  deal_id: string;
  pipeline_slug: string;
  stage_slug: string;
  status: 'open' | 'won' | 'lost';
  amount_cents: number;
  currency?: string;
  probability_bps: number;
}

export interface PipelineWaterfallBridge {
  startDate: string;
  endDate: string;
  pipelineSlug: string | null;
  beginningOpenCents: number | null;
  newPipelineCents: number | null;
  expandedCents: number | null;
  contractedCents: number | null;
  closedWonCents: number | null;
  closedLostCents: number | null;
  endingOpenCents: number | null;
  reconciled: boolean;
  unavailableReason?: 'mixed_currencies';
  dealMovements: {
    added: number;
    expanded: number | null;
    contracted: number | null;
    won: number;
    lost: number;
  };
}

function emptyAmounts() {
  return {
    beginningOpenCents: 0,
    newPipelineCents: 0,
    expandedCents: 0,
    contractedCents: 0,
    closedWonCents: 0,
    closedLostCents: 0,
    endingOpenCents: 0,
  };
}

/**
 * Deterministic Point-in-Time Pipeline Waterfall Calculator (exact integer cents).
 * Within one currency, conserves value strictly:
 *   beginningOpenCents + newPipelineCents + expandedCents
 *   - contractedCents - closedWonCents - closedLostCents === endingOpenCents
 */
export function computePipelineWaterfall(
  startDate: string,
  endDate: string,
  startRows: readonly PipelineSnapshotRow[],
  endRows: readonly PipelineSnapshotRow[],
  pipelineSlug: string | null = null,
): PipelineWaterfallBridge {
  const filterFn = (r: PipelineSnapshotRow) => !pipelineSlug || r.pipeline_slug === pipelineSlug;
  const startMap = new Map<string, PipelineSnapshotRow>();
  for (const r of startRows) if (filterFn(r)) startMap.set(r.deal_id, r);
  const endMap = new Map<string, PipelineSnapshotRow>();
  for (const r of endRows) if (filterFn(r)) endMap.set(r.deal_id, r);

  const byCurrency = new Map<string, ReturnType<typeof emptyAmounts>>();
  const dealMovements = { added: 0, expanded: 0, contracted: 0, won: 0, lost: 0 };
  let changedCurrency = false;

  for (const id of new Set([...startMap.keys(), ...endMap.keys()])) {
    const start = startMap.get(id);
    const end = endMap.get(id);
    const opening = start?.status === 'open' ? start : undefined;
    const ending = end?.status === 'open' ? end : undefined;
    const entry = opening ?? ending;
    if (!entry) continue;

    const currency = entry.currency ?? 'USD';
    const amounts = byCurrency.get(currency) ?? emptyAmounts();
    byCurrency.set(currency, amounts);

    if (!opening) {
      amounts.newPipelineCents += entry.amount_cents;
      amounts.endingOpenCents += entry.amount_cents;
      dealMovements.added += 1;
      continue;
    }

    amounts.beginningOpenCents += opening.amount_cents;
    if (end?.status === 'lost') {
      amounts.closedLostCents += opening.amount_cents;
      dealMovements.lost += 1;
      continue;
    }
    if (!end) {
      amounts.contractedCents += opening.amount_cents;
      if (opening.amount_cents > 0) dealMovements.contracted += 1;
      continue;
    }

    // Both a continuing deal and a win are valued at the ending amount.
    if (end.status === 'won') dealMovements.won += 1;
    if ((end.currency ?? 'USD') !== currency) {
      changedCurrency = true;
      continue;
    }
    if (ending) amounts.endingOpenCents += ending.amount_cents;
    else amounts.closedWonCents += end.amount_cents;

    const delta = end.amount_cents - opening.amount_cents;
    if (delta > 0) {
      amounts.expandedCents += delta;
      dealMovements.expanded += 1;
    } else if (delta < 0) {
      amounts.contractedCents -= delta;
      dealMovements.contracted += 1;
    }
  }

  if (changedCurrency || byCurrency.size > 1) {
    return {
      startDate,
      endDate,
      pipelineSlug,
      beginningOpenCents: null,
      newPipelineCents: null,
      expandedCents: null,
      contractedCents: null,
      closedWonCents: null,
      closedLostCents: null,
      endingOpenCents: null,
      reconciled: false,
      unavailableReason: 'mixed_currencies',
      dealMovements: changedCurrency ? { ...dealMovements, expanded: null, contracted: null } : dealMovements,
    };
  }

  const amounts = byCurrency.values().next().value ?? emptyAmounts();
  const computedEnd =
    amounts.beginningOpenCents +
    amounts.newPipelineCents +
    amounts.expandedCents -
    amounts.contractedCents -
    amounts.closedWonCents -
    amounts.closedLostCents;

  return {
    startDate,
    endDate,
    pipelineSlug,
    ...amounts,
    reconciled: computedEnd === amounts.endingOpenCents,
    dealMovements,
  };
}
