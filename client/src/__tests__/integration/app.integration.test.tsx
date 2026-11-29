import { cleanup, screen, waitFor, within } from '@testing-library/react';
import type { DeepServerTestEnv } from '@videodeck/test-infra/deepServerTestEnv';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import i18n from '../../i18n';
import { queryCardByTitle } from './drivers/searchDrivers';
import { channelRow, fetchPlaylist, folderSection } from './drivers/statusDrivers';
import { refreshCacheAndWait, renderApp } from './render-app';
import { forwardedRequests, startBackend, stopBackend } from './test-env';

/**
 * Client integration (vita-tracker style): the real <App /> against the
 * real backend booted by the global setup. Only the backend's external
 * world is fake — everything between the UI and the fetch proxy is real.
 */

let env: DeepServerTestEnv;

/** The summary POST requests the page has sent, counted at the fetch proxy that forwards them to the backend */
const summaryPosts = () =>
  forwardedRequests().filter(({ method, path }) => method === 'POST' && path.endsWith('/summary'));

beforeAll(async () => {
  env = await startBackend();
});

afterAll(async () => {
  await stopBackend();
});

afterEach(() => {
  cleanup();
});

describe('client integration — real backend', () => {
  it('reindexes, finds the seeded video and serves details with a mock-LLM summary', async () => {
    await refreshCacheAndWait();

    const searchPage = await renderApp('/');

    // Search without diacritics — the real analyzer folds the seeded title
    // (and its highlight splits the card title into a <mark> plus text). The
    // list shows every seeded video before the query lands, so wait for the
    // filtered result set: the other cards have to disappear.
    const input = await screen.findByLabelText('Fraza wyszukiwania');
    await searchPage.user.type(input, 'gleboka');
    await searchPage.user.keyboard('{Enter}');
    await waitFor(() => {
      expect(queryCardByTitle('Głęboka integracja')).toBeInTheDocument();
      expect(queryCardByTitle('Historia kosmosu')).not.toBeInTheDocument();
      expect(queryCardByTitle('Drugi kanał wideo')).not.toBeInTheDocument();
    });

    searchPage.unmount();

    // The details come from the real endpoint (seeded info.json). Opening the
    // page only reads the stored summary, and the button's POST runs the real
    // summary pipeline against the mock OpenAI server.
    const requestsBefore = env.mockOpenai.requests.length;
    const detail = await renderApp('/video/deepE2e0001');
    await screen.findByRole('heading', { name: 'Głęboka integracja' });
    expect(await screen.findByText('Deep test description.', undefined, { timeout: 10_000 })).toBeInTheDocument();
    const generate = await screen.findByRole('button', { name: i18n.t('video.summaryGenerate') }, { timeout: 10_000 });
    // Had the page sent a summary POST without a click, the button would be
    // disabled by now and the fetch proxy would have counted the request,
    // even before the mock provider receives it
    expect(generate).toBeEnabled();
    expect(summaryPosts()).toHaveLength(0);
    expect(env.mockOpenai.requests).toHaveLength(requestsBefore);
    expect(screen.queryByText('Fake summary.')).toBeNull();

    await detail.user.click(generate);

    expect(await screen.findByText('Fake summary.', undefined, { timeout: 10_000 })).toBeInTheDocument();
    expect(summaryPosts()).toHaveLength(1);
    expect(env.mockOpenai.requests).toHaveLength(requestsBefore + 1);
    expect(screen.getByTestId('video-player').getAttribute('src')).toMatch(
      /\/api\/videos\/file\/20260101_G%C5%82%C4%99boka%20integracja\.mp4\?folder=/,
    );
  });

  it('searches inside one channel from the console row, using the channel name', async () => {
    // The console link has to carry the name the search filters by
    // (channelName), not the folder path: the index is seeded with two
    // channels whose names differ from their folders.
    await refreshCacheAndWait();

    const page = await renderApp('/download');
    const row = await channelRow(env.folder('channel-two'));

    await page.user.click(within(row).getByRole('button', { name: 'Więcej akcji' }));
    const link = await screen.findByRole('menuitem', { name: 'Szukaj w tym kanale' });
    expect(link).toHaveAttribute('href', '/?channel=Drugi%20kana%C5%82');

    await page.user.click(link);

    // The list page arrives filtered to that channel: only its video shows,
    // and the channel select names the channel rather than an unknown value
    expect(await screen.findByText('Drugi kanał wideo')).toBeInTheDocument();
    expect(await screen.findByRole('combobox', { name: 'Kanał' })).toHaveTextContent('Drugi kanał');
    expect(page.router.state.location.search).toBe('?channel=Drugi%20kana%C5%82');
    expect(screen.queryByText('Głęboka integracja')).toBeNull();
  });

  it('downloads the playlist and runs a queue job through the fake yt-dlp', async () => {
    const page = await renderApp('/download');

    // The console keeps every folder behind its channel row. The seeded folder
    // has no list.json yet, so its row leads with the playlist fetch; the fake
    // yt-dlp answers with two NDJSON entries.
    await fetchPlaylist(page.user, env.folder('channel-integration'));

    // The list.json that fetch wrote is what the row opens on, and the videos
    // are already loaded by the time the section renders
    const section = await folderSection(env.folder('channel-integration'));
    await within(section).findByText('Fake playlist video 1');

    // Enqueue the first entry: the real queue spawns the fake yt-dlp, which
    // writes the video files; the item flips to the downloaded state.
    const downloadButtons = within(section).getAllByRole('button', { name: 'Pobierz' });
    expect(downloadButtons.length).toBeGreaterThan(0);
    if (downloadButtons[0]) {
      await page.user.click(downloadButtons[0]);
    }
    await within(section).findByText('Pobrano', undefined, { timeout: 30_000 });
  });
});
