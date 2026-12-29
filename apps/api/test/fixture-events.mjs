import { ConnectionsEventEmitter } from '../dist/index.js';

// API writes return before independent webhook and playbook hooks finish.
// Keep the real emitter, but let PostgreSQL fixtures observe the work they started.
export class FixtureEvents extends ConnectionsEventEmitter {
  #pending = [];

  addOnEmitHook(hook) {
    super.addOnEmitHook(event => {
      const work = Promise.resolve().then(() => hook(event));
      this.#pending.push(work);
      return work;
    });
  }

  async settleHooks() {
    // First let the emitter schedule its hooks. A playbook may itself emit more events.
    await Promise.resolve();
    const errors = [];
    while (this.#pending.length) {
      const results = await Promise.allSettled(this.#pending.splice(0));
      for (const result of results) {
        if (result.status === 'rejected') errors.push(result.reason);
      }
    }
    if (errors.length) throw new AggregateError(errors, 'CRM fixture event hook failed');
  }
}
