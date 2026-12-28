export async function withRollback(pool, run, begin = 'BEGIN') {
  const client = await pool.connect();
  let failure;
  let destroy = true;
  try {
    await client.query(begin);
    return await run(client);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await client.query('ROLLBACK');
      const status = client.getTransactionStatus?.();
      if (status != null && status !== 'I') throw Error('Client still in transaction after rollback');
      destroy = false;
    } catch (error) {
      if (failure) throw new AggregateError([failure, error], 'Operation and rollback failed');
      throw error;
    } finally {
      client.release(destroy);
    }
  }
}
