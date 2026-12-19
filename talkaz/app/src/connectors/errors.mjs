// Neutral connector error: messages never contain tokens or URLs.
export class ConnectorError extends Error {
  constructor(message, code) { super(message); this.name = 'ConnectorError'; this.code = code; }
}
