const PREFIX = 'routing-effect:';

/** The id of the one event a routing run's terminal decision records: its direct answer or its goal completion. */
export function routingEffectEventId(routingRunId: string): string {
  return `${PREFIX}${routingRunId}`;
}

/** The routing run whose terminal decision recorded event `eventId`, or undefined for any other event. */
export function routingRunOfEffect(eventId: string): string | undefined {
  return eventId.startsWith(PREFIX) && eventId.length > PREFIX.length ? eventId.slice(PREFIX.length) : undefined;
}
