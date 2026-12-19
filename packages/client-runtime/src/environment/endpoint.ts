import { joinBasePathname } from "@t3tools/shared/proxyBasePath";

export * from "@t3tools/shared/advertisedEndpoint";

export const environmentEndpointUrl = (httpBaseUrl: string, pathname: string): string => {
  const url = new URL(httpBaseUrl);
  url.pathname = joinBasePathname(url.pathname, pathname);
  url.search = "";
  url.hash = "";
  return url.toString();
};
