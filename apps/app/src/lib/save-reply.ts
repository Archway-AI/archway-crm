export async function saveReply(response: Response | null) {
  if (!response?.ok) return null;
  const body = await response.json().catch(() => null);
  return body?.ok === true ? body as Record<string, unknown> : null;
}

export async function savedTask(response: Response | null, id?: string) {
  const task = (await saveReply(response))?.task as Record<string, unknown> | undefined;
  return task?.id && (!id || id === task.id) ? task : null;
}
