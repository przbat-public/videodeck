import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { useServerHealth } from '../hooks/useServerHealth';
import { Button } from './ui/Button';

/**
 * One banner for a stack whose search backend is gone. It sits in the shell, so
 * every page says the same thing instead of each turning a dependency failure
 * into its own "something went wrong". The retry asks `/health` right away, and
 * the banner clears itself as soon as Elasticsearch answers again.
 *
 * A cluster that answers but refuses writes, as it does on a nearly full disk,
 * gets the same banner with a message of its own. Search still works, but
 * newly downloaded videos do not get into the search index. After a download
 * the server retries indexing the new video after 30 seconds, 2 minutes and
 * 8 minutes, then gives up, about 10.5 minutes in (`INDEX_RETRY_DELAYS_MS` in
 * the server's `postJobIndexing.ts`). So the message tells the user how to
 * recover, in the labels the gear menu shows: once Elasticsearch accepts
 * writes again, run "Refresh index" with the "missing only" checkbox cleared.
 * When Elasticsearch does not answer at all, the outage message wins, since
 * nothing works then.
 *
 * The banner renders inside a `role="status"` live region, an element whose
 * new text a screen reader reads out. The region stays mounted while
 * everything is healthy, because a live region added to the page together
 * with its text is not announced. `LibraryAnnouncer` stays mounted for the
 * same reason: it is a visually hidden copy of the sentence `LibraryNotice`
 * shows when new channels are found on a drive.
 * Here the region wraps the visible banner itself, so the message is in the
 * accessibility tree only once, and a message that appears in the empty
 * region is read out.
 *
 * This is the only component that polls: the pages and the menu read the same
 * state from the store.
 */
export function ElasticsearchBanner(): JSX.Element {
  const { t } = useTranslation();
  const { elasticsearch, writesRefused, recheck } = useServerHealth();

  let message: string | null = null;
  if (elasticsearch === 'down') {
    message = t('health.elasticsearchDown');
  } else if (writesRefused) {
    message = t('health.elasticsearchReadOnly', {
      refresh: t('reindex.start'),
      onlyMissing: t('reindex.onlyMissing'),
    });
  }

  return (
    // With nothing to say, the region is empty and draws no box of its own.
    // The visible banner exists only while a message applies.
    <div role="status" aria-live="polite">
      {message !== null && (
        <div className="health-banner">
          <span className="health-banner-text">{message}</span>
          <Button size="small" onClick={() => void recheck()}>
            {t('health.recheck')}
          </Button>
        </div>
      )}
    </div>
  );
}
