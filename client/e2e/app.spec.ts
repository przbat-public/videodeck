import { expect, test } from '@playwright/test';
import { expandChannel, json, mockApi, video } from './helpers';

test.describe('search page', () => {
  test('the URL drives the form and the results', async ({ page }) => {
    await mockApi(page, {
      search: (params) => {
        expect(params.get('q')).toBe('motor');
        expect(params.get('sort')).toBe('views-desc');
        expect(params.get('category')).toBe('fpv');
        expect(params.get('channel')).toBe('Kanał E2E');
        expect(params.get('offset')).toBe('0');
        return { videos: [video('v1', 'Silnik krokowy')], totalCount: 1 };
      },
    });

    await page.goto('/?q=motor&sort=views-desc&category=fpv&channel=Kana%C5%82+E2E');

    await expect(page.getByPlaceholder('Szukaj filmów po opisie...')).toHaveValue('motor');
    await expect(page.getByRole('combobox', { name: 'Sort' })).toContainText('Najwięcej wyświetleń');
    await expect(page.getByRole('combobox', { name: 'Kategoria' })).toContainText('fpv');
    await expect(page.getByRole('combobox', { name: 'Kanał' })).toContainText('Kanał E2E');
    await expect(page.getByLabel('Od daty')).toHaveCount(0);
    await expect(page.getByLabel('Do daty')).toHaveCount(0);
    await expect(page.getByText('Silnik krokowy')).toBeVisible();
    // the URL is not rewritten for valid parameters
    expect(new URL(page.url()).search).toContain('q=motor');
  });

  test('the matched phrase is highlighted with a visible background', async ({ page }) => {
    await mockApi(page, { search: () => ({ videos: [video('v1', 'Silnik krokowy')], totalCount: 1 }) });

    await page.goto('/?q=krokowy');

    const mark = page.locator('mark.search-highlight');
    await expect(mark).toBeVisible();
    // The rule read `background-color: var(--color-surface) 3cd` — a leftover
    // hex tail the browser drops, which left the highlight transparent.
    const background = await mark.evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(background).not.toBe('rgba(0, 0, 0, 0)');
    expect(background).not.toBe('transparent');
  });

  test('the language switcher flips the UI to English and back', async ({ page }) => {
    await mockApi(page);

    await page.goto('/');
    await expect(page.getByPlaceholder('Szukaj filmów po opisie...')).toBeVisible();

    await page.getByRole('button', { name: 'Menu aplikacji' }).click();
    await page.getByRole('menuitem', { name: 'English' }).click();
    await expect(page.getByPlaceholder('Search videos by description...')).toBeVisible();

    // The menu now speaks English, including the list-page index actions.
    await page.getByRole('button', { name: 'App menu' }).click();
    await expect(page.getByRole('menuitem', { name: 'Refresh index' })).toBeVisible();
    await page.keyboard.press('Escape');

    await page.getByRole('button', { name: 'App menu' }).click();
    await page.getByRole('menuitem', { name: 'Polski' }).click();
    await expect(page.getByPlaceholder('Szukaj filmów po opisie...')).toBeVisible();
  });

  test('the theme switcher sets data-theme and survives a reload', async ({ page }) => {
    await mockApi(page);

    await page.goto('/');

    await page.getByRole('button', { name: 'Menu aplikacji' }).click();
    await page.getByRole('menuitem', { name: 'Ciemny' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  });

  test('Rebuild indices asks first, with Cancel focused, and Escape sends nothing', async ({ page }) => {
    // The rebuild empties every index. jsdom stubs showModal, so the focus the
    // browser gives the dialog is checked here; the AppMenu unit test covers
    // the cancel path itself.
    await mockApi(page);
    let recreatePosts = 0;
    await page.context().route('**/api/videos/recreateIndices', async (route) => {
      if (route.request().method() === 'POST') {
        recreatePosts += 1;
      }
      await route.fulfill(json({ message: 'Indices recreation process started', status: 'ok' }, 202));
    });

    await page.goto('/');
    const gear = page.getByRole('button', { name: 'Menu aplikacji' });
    await gear.click();
    await page.getByRole('menuitem', { name: 'Odbuduj indeksy' }).click();

    const dialog = page.getByRole('dialog', { name: 'Odbudować wszystkie indeksy?' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Anuluj' })).toBeFocused();

    // The route handler hears of a request some time after the page sends
    // it, so the check waits for the request itself, a second at most
    const sent = page
      .waitForRequest((request) => request.url().includes('/api/videos/recreateIndices'), { timeout: 1000 })
      .then(
        () => true,
        () => false,
      );
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(gear).toBeFocused();
    expect(await sent).toBe(false);
    expect(recreatePosts).toBe(0);
  });

  test('the sort select opens the list and changes the sort', async ({ page }) => {
    const sorts: (string | null)[] = [];
    await mockApi(page, {
      search: (params) => {
        sorts.push(params.get('sort'));
        return { videos: [], totalCount: 0 };
      },
    });

    await page.goto('/');
    await expect.poll(() => sorts.length).toBeGreaterThan(0);
    // The default sort is the server's default too, so the URL omits it.
    expect(sorts.at(0)).toBeNull();

    await page.getByRole('combobox', { name: 'Sort' }).click();
    await page.getByRole('option', { name: 'Najstarsze' }).click();

    await expect(page.getByRole('combobox', { name: 'Sort' })).toContainText('Najstarsze');
    await expect.poll(() => sorts).toContain('date-asc');
  });

  test('scrolling to the end of the results loads the next page by itself', async ({ page }) => {
    const offsets: (string | null)[] = [];
    const firstPage = Array.from({ length: 30 }, (_, index) => video(`v${index}`, `Film ${index + 1}`));
    await mockApi(page, {
      search: (params) => {
        offsets.push(params.get('offset'));
        return params.get('offset') === '30'
          ? { videos: [video('v30', 'Ostatni film')], totalCount: 31 }
          : { videos: firstPage, totalCount: 31 };
      },
    });

    await page.goto('/');
    await expect(page.getByText('Film 1', { exact: true })).toBeVisible();
    // Ten rows of cards keep the end of the list out of reach for now
    expect(offsets).not.toContain('30');

    await page.getByRole('button', { name: 'Pokaż więcej' }).scrollIntoViewIfNeeded();

    await expect(page.getByText('Ostatni film')).toBeVisible();
    expect(offsets).toContain('30');
    await expect(page.getByRole('button', { name: 'Pokaż więcej' })).toBeHidden();
  });

  test('coming back from a video restores the place in the results', async ({ page }) => {
    const firstPage = Array.from({ length: 30 }, (_, index) => video(`v${index}`, `Film ${index + 1}`));
    await mockApi(page, {
      search: (params) =>
        params.get('offset') === '30'
          ? { videos: [video('v30', 'Ostatni film', { videoId: 'e2eid30' })], totalCount: 31 }
          : { videos: firstPage, totalCount: 31 },
    });

    await page.goto('/');
    await expect(page.getByText('Film 1', { exact: true })).toBeVisible();

    // A long session: two pages read, so the place has something to come back to
    await page.getByRole('button', { name: 'Pokaż więcej' }).scrollIntoViewIfNeeded();
    await expect(page.getByText('Ostatni film')).toBeVisible();

    // The reader stops halfway down the list and opens a result from there
    const target = page.getByRole('link', { name: /Film 12/ });
    await target.scrollIntoViewIfNeeded();
    const { leftAt, max } = await page.evaluate(() => ({
      leftAt: window.scrollY,
      max: document.body.scrollHeight - window.innerHeight,
    }));
    // Neither the top nor the bottom: a restore that clamps lands elsewhere
    expect(leftAt).toBeGreaterThan(100);
    expect(leftAt).toBeLessThan(max);
    await target.click();
    await expect(page.getByTestId('video-player')).toBeVisible();

    // Back, the way a reader goes back: browser history, URL intact
    await page.goBack();

    // The page comes back with the second page of results and with the offset
    // the reader left, in a real layout this time (jsdom asserts the call only)
    await expect(page.getByText('Ostatni film')).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(leftAt);
  });

  test('an empty phrase shows the no-results message', async ({ page }) => {
    await mockApi(page, { search: () => ({ videos: [], totalCount: 0 }) });

    await page.goto('/');

    await expect(page.getByText('Brak filmów. Spróbuj innego zapytania.')).toBeVisible();
  });

  test('Enter commits the typed phrase from the keyboard', async ({ page }) => {
    const queries: (string | null)[] = [];
    await mockApi(page, {
      search: (params) => {
        queries.push(params.get('q'));
        return { videos: [video('v1', 'Film z Entera')], totalCount: 1 };
      },
    });

    await page.goto('/');

    const input = page.getByLabel('Fraza wyszukiwania');
    await input.fill('dron');
    await input.press('Enter');

    await expect(page.getByText('Film z Entera')).toBeVisible();
    // The initial (empty-phrase) search resolves first and also matches the
    // mock — wait for the Enter-committed search to actually hit the API
    await expect.poll(() => queries).toContain('dron');
  });

  test('a search failure shows the error toast', async ({ page }) => {
    await mockApi(page);
    // Registered after mockApi, so this route wins for the search endpoint
    await page.route('**/api/videos/search**', (route) => route.fulfill(json({ error: 'Elasticsearch is down' }, 500)));

    await page.goto('/');

    // The toast is announced in its own live region...
    await expect(page.locator('[role="status"]').getByText(/Nie udało się wyszukać filmów/)).toBeVisible();
    // ...and the results area carries the reason instead of "no results".
    await expect(page.getByText('Błąd: Nie udało się wyszukać filmów')).toBeVisible();
  });
});

test.describe('video details', () => {
  test('player, subtitles and the back link', async ({ page }) => {
    await mockApi(page, {
      search: () => ({
        videos: [video('v1', 'Film z napisami', { videoId: 'e2eid12345' })],
        totalCount: 1,
      }),
      details: {
        details: {
          title: 'Film z napisami',
          description: 'Opis',
          uploadDate: '20240615',
          viewCount: 1234,
          likeCount: 0,
          channelName: 'Kanał E2E',
          comments: [{ id: 'e2e-c1', text: 'Komentarz pierwszy' }],
          commentCount: 2,
          videoPath: 'v1.mp4',
          thumbnailPath: 'v1.webp',
          subtitlePath: 'v1.en.vtt',
          subtitles: [{ path: 'v1.en.vtt', lang: 'en' }],
          folderPath: '/videos/e2e',
        },
      },
    });

    await page.goto('/');

    // The card opens the detail page in place.
    await page.getByText('Film z napisami').click();

    const player = page.getByTestId('video-player');
    await expect(player).toBeVisible();
    await expect(player).toHaveAttribute('src', `/api/videos/file/v1.mp4?folder=${encodeURIComponent('/videos/e2e')}`);
    const track = player.locator('track');
    await expect(track).toHaveAttribute('kind', 'subtitles');
    await expect(track).toHaveAttribute('srcLang', 'en');
    await expect(track).toHaveAttribute('label', 'Angielski');
    await expect(track).toHaveAttribute(
      'src',
      `/api/videos/file/v1.en.vtt?folder=${encodeURIComponent('/videos/e2e')}`,
    );
    // Opening the page only reads the stored summary; the button generates one
    const generate = page.getByRole('button', { name: 'Wygeneruj streszczenie' });
    await expect(generate).toBeVisible();
    await expect(page.getByText('Streszczenie E2E')).toHaveCount(0);
    await generate.click();
    await expect(page.getByText('Streszczenie E2E')).toBeVisible();

    // the first page of comments comes with details; more are paged in
    await expect(page.getByText('Komentarz pierwszy')).toBeVisible();
    await page.getByRole('button', { name: 'Pokaż więcej komentarzy (1/2)' }).click();
    await expect(page.getByText('Komentarz drugi')).toBeVisible();

    await page.getByRole('link', { name: /Wróć do listy/ }).click();
    await expect(page).toHaveURL(/\/$/);
  });

  test('a details failure shows the message and the back link', async ({ page }) => {
    await mockApi(page, {
      search: () => ({ videos: [video('v1', 'Film bez szczegółów', { videoId: 'e2eid12345' })], totalCount: 1 }),
    });
    // Registered after mockApi, so this route wins for the details endpoint.
    await page.route('**/api/videos/**/details', (route) => route.fulfill(json({ error: 'nope' }, 500)));

    await page.goto('/');

    await page.getByText('Film bez szczegółów').click();

    await expect(page.getByText(/^Błąd:/)).toBeVisible();
    // The detail page has no back bar anymore; the top bar back link leads home.
    await expect(page.getByRole('link', { name: /Wróć do listy/ })).toBeVisible();
  });
});

test.describe('status page', () => {
  test('shows the channels and their configuration', async ({ page }) => {
    await mockApi(page, {
      list: {
        videos: [{ id: 'e2e-v1', title: 'Film E2E', url: 'https://yt/v1' }],
        downloadStatuses: {},
        lastUpdatedDates: {},
      },
    });

    await page.goto('/download');

    // The console lists every configured folder as a row of the channel table
    await expect(page.getByRole('table')).toBeVisible();
    await expect(page.getByText('/videos/e2e')).toBeVisible();
    for (const column of ['Kanał', 'Filmy', 'Kolejka', 'Akcje']) {
      await expect(page.getByRole('columnheader', { name: column })).toBeVisible();
    }

    // The folder's own section (the video list) opens under the row, and the
    // list arrives with it; the config form and the playlist are reached from
    // the row menu, not from buttons in here
    await expandChannel(page);
    const expanded = page.locator('.channel-expanded-row');
    await expect(expanded.getByText('Film E2E')).toBeVisible();
    await page.locator('.channel-row').first().getByRole('button', { name: 'Więcej akcji' }).click();
    // The channel's list.json is there, so the playlist entry leads the menu
    await expect(page.getByRole('menuitem', { name: 'Aktualizuj playlistę' })).toBeEnabled();
    await page.getByRole('menuitem', { name: 'Edytuj config.json' }).click();
    const dialog = page.getByRole('dialog', { name: 'Konfiguracja folderu' });
    await expect(dialog.getByLabel('Adres kanału YouTube:')).toBeVisible();
    // The video list is still where it was: the dialog never touched the row
    await expect(expanded.getByText('Film E2E')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    // The download page is reachable through the gear menu; the brand link
    // leads back to the list.
    await page.getByRole('button', { name: 'Menu aplikacji' }).click();
    await expect(page.getByRole('menuitem', { name: 'Pobieranie filmów' })).toBeVisible();
  });

  test('queue controls: pause and resume', async ({ page }) => {
    await mockApi(page);

    await page.goto('/download');

    await expect(page.getByRole('button', { name: 'Pauza kolejki' })).toBeVisible();
    await page.getByRole('button', { name: 'Pauza kolejki' }).click();

    await expect(page.getByRole('button', { name: 'Wznów kolejkę' })).toBeVisible();
    await page.getByRole('button', { name: 'Wznów kolejkę' }).click();
    await expect(page.getByRole('button', { name: 'Pauza kolejki' })).toBeVisible();
  });

  test('a running job shows the progress bar instead of the log', async ({ page }) => {
    await mockApi(page, {
      status: {
        videosFolderPath: ['/videos/e2e'],
        folderConfigs: { '/videos/e2e': { channelUrl: 'https://yt/@e2e' } },
        downloadDefaults: { maxHeight: 2160, subLangs: ['en'], writeComments: true },
        indexedFolders: ['/videos/e2e'],
        listExists: { '/videos/e2e': true },
        unavailableFolders: [],
        status: 'ok',
        elasticsearch: 'ok',
      },
      list: {
        videos: [{ id: 'e2e-v1', title: 'Film E2E', url: 'https://yt/v1' }],
        downloadStatuses: {},
        lastUpdatedDates: {},
      },
    });
    // Registered after mockApi, so this route wins for the plain queue GET.
    // The anchored path keeps /queue/pause and /queue/finished on mockApi.
    await page.route(/\/api\/folder\/queue(?:\?.*)?$/, (route) => {
      if (route.request().method() === 'GET') {
        return route.fulfill(
          json({
            total: 1,
            jobs: [
              {
                id: 'job-1',
                folderPath: '/videos/e2e',
                videoId: 'e2e-v1',
                videoUrl: 'https://yt/v1',
                type: 'download',
                status: 'running',
                progress: 42.4,
                log: ['[download] Destination: Film E2E.mp4'],
                logLineCount: 1,
                createdAt: '2026-01-01T00:00:00.000Z',
              },
            ],
            paused: false,
          }),
        );
      }
      return route.fallback();
    });

    await page.goto('/download');
    await expandChannel(page);
    // The rows load with the row itself: no second click between the two
    await expect(page.getByText('Film E2E')).toBeVisible();

    const bar = page.getByRole('progressbar');
    await expect(bar).toBeVisible();
    await expect(bar).toHaveAttribute('aria-valuenow', '42');
    // While running, the bar replaces the log entirely.
    await expect(page.locator('.output-line')).toHaveCount(0);
    await expect(page.getByText('Pobieranie: 42%')).toBeVisible();
  });
});
