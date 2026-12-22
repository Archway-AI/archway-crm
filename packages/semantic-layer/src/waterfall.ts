export interface PipelineSnapshotRow {
  deal_id: string;
  pipeline_slug: string;
  stage_slug: string;
  status: 'open' | 'won' | 'lost';
  amount_cents: number;
  probability_bps: number;
}

export interface PipelineWaterfallBridge {
  startDate: string;
  endDate: string;
  pipelineSlug: string | null;
  beginningOpenCents: number;
  newPipelineCents: number;
  expandedCents: number;
  contractedCents: number;
  closedWonCents: number;
  closedLostCents: number;
  endingOpenCents: number;
  reconciled: boolean;
  dealMovements: {
    added: number;
    expanded: number;
    contracted: number;
    won: number;
    lost: number;
  };
}

/**
 * Deterministic Point-in-Time Pipeline Waterfall Calculator (exact integer cents).
 * Conserves value strictly:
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

  let beginningOpenCents = 0;
  let newPipelineCents = 0;
  let expandedCents = 0;
  let contractedCents = 0;
  let closedWonCents = 0;
  let closedLostCents = 0;
  let endingOpenCents = 0;
  const dealMovements = { added: 0, expanded: 0, contracted: 0, won: 0, lost: 0 };

  const allDealIds = new Set([...startMap.keys(), ...endMap.keys()]);

  for (const id of allDealIds) {
    const s = startMap.get(id);
    const e = endMap.get(id);
    const startOpen = s?.status === 'open' ? s.amount_cents : 0;
    const endOpen = e?.status === 'open' ? e.amount_cents : 0;

    beginningOpenCents += startOpen;
    endingOpenCents += endOpen;

    if (startOpen === 0 && endOpen > 0) {
      // Newly entered open pipeline during window
      newPipelineCents += endOpen;
      dealMovements.added += 1;
    } else if (startOpen > 0 && endOpen > 0) {
      // Remained open: capture expansion or contraction
      const delta = endOpen - startOpen;
      if (delta > 0) {
        expandedCents += delta;
        dealMovements.expanded += 1;
      } else if (delta < 0) {
        contractedCents += Math.abs(delta);
        dealMovements.contracted += 1;
      }
    } else if (startOpen > 0 && endOpen === 0) {
      // Exited open pipeline: classify won, lost, or removed (contracted)
      if (e?.status === 'won') {
        const delta = e.amount_cents - startOpen;
        if (delta > 0) {
          expandedCents += delta;
          dealMovements.expanded += 1;
        } else if (delta < 0) {
          contractedCents += Math.abs(delta);
          dealMovements.contracted += 1;
        }
        closedWonCents += e.amount_cents;
        dealMovements.won += 1;
      } else if (e?.status === 'lost') {
        closedLostCents += startOpen;
        dealMovements.lost += 1;
      } else {
        contractedCents += startOpen;
        dealMovements.contracted += 1;
      }
    }
  }

  const computedEnd =
    beginningOpenCents +
    newPipelineCents +
    expandedCents -
    contractedCents -
    closedWonCents -
    closedLostCents;

  return {
    startDate,
    endDate,
    pipelineSlug,
    beginningOpenCents,
    newPipelineCents,
    expandedCents,
    contractedCents,
    closedWonCents,
    closedLostCents,
    endingOpenCents,
    reconciled: computedEnd === endingOpenCents,
    dealMovements,
  };
}
