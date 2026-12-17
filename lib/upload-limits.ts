/**
 * Uploads that travel in a Server Action body (profile resumé and photo, application documents,
 * event flyers) must fit in one hosted request: the hosting platform refuses request bodies over
 * 4.5 MB before the app sees them. The file limit leaves room for the request's form envelope.
 * Files sent straight to Storage with a signed upload URL (club tasks, feedback screenshots) are
 * not bound by this.
 */
export const REQUEST_UPLOAD_MAX_BYTES = 4 * 1024 * 1024

/** The same limit in the words every upload form uses. */
export const REQUEST_UPLOAD_MAX_LABEL = "4 MB"
