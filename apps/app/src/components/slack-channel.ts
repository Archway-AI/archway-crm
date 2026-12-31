export function isChannelId(channel: string) {
  return /^[CGD][A-Z0-9]{5,}$/.test(channel);
}

export function channelLabel(channel: string) {
  if (!channel) return 'Workspace default';
  if (isChannelId(channel)) return 'Channel name unavailable';
  return '#' + channel.replace(/^#/, '');
}

// Keep the destination identifiable when authorizing a send.
export function channelDestination(channel: string) {
  return isChannelId(channel) ? channelLabel(channel) + ' (' + channel + ')' : channelLabel(channel);
}
