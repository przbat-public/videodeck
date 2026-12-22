// The shared test setup: jest-dom matchers, i18n, toast mock, jsdom
// polyfills (matchMedia included) and per-test cleanup.
import { configure } from '@testing-library/react';
import { beforeEach } from 'vitest';
import { resetElasticsearchState } from '../../utils/elasticsearchStatus';
import { resetServerState } from './test-env';
import '../../test/setup';

// Every wait here covers real requests to the in-process server, and the first
// render of a file also loads its lazy page. That takes a third of a second on
// a fast machine and passed the library's default limit of one second on CI
// runners, in whichever test a random order put first.
configure({ asyncUtilTimeout: 15_000 });

// The Elasticsearch state is one module-level store for the whole app (the
// banner reads it, any 503 writes it) and a test file keeps its module
// registry, so the test that stops the fake cluster would otherwise leave the
// next test's banner up before anything failed. The mirror image lives in the
// in-process server: its own module-level caches outlive a test too, so both
// halves are dropped here rather than in whichever test happened to write.
beforeEach(async () => {
  resetElasticsearchState();
  await resetServerState();
});
