import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { directoryQuery } from "~/components/explore/hooks";
import { api } from "~/lib/api";

/** Reads an operation before its screen asks, and only when this phone has nothing to show for it yet. */
function warm(client: QueryClient, operation: string) {
  if (client.getQueryState([operation, null])) return;
  void client.prefetchQuery({ queryKey: [operation, null], queryFn: ({ signal }) => api.get(operation, undefined, { signal }) });
}

/** How long after Home's answer the other tabs are read, so they never compete with Home for the connection. */
const TABS_DELAY_MS = 600;

/**
 * Makes the first open of each screen quicker. Signing in reads Home while the account itself is still being
 * read, not after it; once Home is up, the other tabs read what they open on. A phone that kept its screens
 * (lib/saved-screens.ts) already has something to show, so it sends nothing extra.
 */
export function usePrefetchScreens(signedIn: boolean, homeOpen: boolean) {
  const client = useQueryClient();
  useEffect(() => {
    if (!signedIn) return;
    warm(client, "home.view");
    warm(client, "applications.view");
  }, [client, signedIn]);
  useEffect(() => {
    if (!signedIn || !homeOpen) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      if (timer || client.getQueryState(["home.view", null])?.status !== "success") return;
      timer = setTimeout(() => {
        if (!client.getQueryState(directoryQuery.queryKey)) void client.prefetchQuery(directoryQuery);
        warm(client, "clubs.saved");
        warm(client, "calendar.view");
        warm(client, "profile");
      }, TABS_DELAY_MS);
    };
    start();
    const unsubscribe = client.getQueryCache().subscribe(event => { if (event.type === "updated") start(); });
    return () => { unsubscribe(); clearTimeout(timer); };
  }, [client, signedIn, homeOpen]);
}
