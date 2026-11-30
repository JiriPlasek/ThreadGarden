/**
 * An error a request answers with its `code` (`INVALID_PARAMS`, `NOT_FOUND`,
 * …). Its own module, so code below the server (the history catalog, say)
 * can throw one without depending on the router.
 */
export class ServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ServiceError';
  }
}
