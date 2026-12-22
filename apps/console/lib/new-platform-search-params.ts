// Next.js hands a repeated query key (?a=1&a=2) to a page as an array.
type SearchParamValue = string | string[] | undefined;

export type NewPlatformSearchParams = {
  error?: SearchParamValue;
  source?: SearchParamValue;
  tenant_id?: SearchParamValue;
};

function singleValue(value: SearchParamValue): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/**
 * What /platforms/new reads from its query string. Only a single string value
 * counts; a repeated key falls back to the default. Next.js has already
 * URL-decoded each value, so `error` is shown as given: decoding it again would
 * throw a URIError on text like "%zz" and fail the page. Length caps are left
 * to recordPublicEvent, which applies them to every caller.
 */
export function readNewPlatformSearchParams(params?: NewPlatformSearchParams) {
  return {
    source: singleValue(params?.source) ?? "direct",
    tenantId: singleValue(params?.tenant_id) ?? "public",
    errorMessage: singleValue(params?.error) ?? ""
  };
}
