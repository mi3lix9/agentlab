// What the Cloudflare steps fail with besides the core's Failed and Needs.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// A refused Cloudflare call; `status` is the HTTP status (0 when Cloudflare answered 200 with success: false).
export class ApiError extends Schema.TaggedError<ApiError>()('ApiError', {
  message: Schema.String,
  status: Schema.Number,
}) {}

// finishHttps can't take the next step yet; HTTPS stays as it is and apply carries on.
export class HttpsNotReady extends Schema.TaggedError<HttpsNotReady>()('HttpsNotReady', {
  message: Schema.String,
}) {}
