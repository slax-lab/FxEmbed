// Live X smoke test. Runs against the real api.x.com through the built atmosphere
// package, so a regression in the guest auth / User-Agent / GraphQL path fails CI
// on merge to dev, beta and main. Rendering is covered by the deterministic unit
// suite; this only verifies that live status and article lookups still work.
import { setTwitterProviderEnv, setTwitterProxyRuntime } from '../../packages/atmosphere/dist/providers/twitter-runtime.js';
import { graphqlRequest } from '../../packages/atmosphere/dist/providers/twitter/graphql/request.js';
import { TweetResultByRestIdQuery } from '../../packages/atmosphere/dist/providers/twitter/graphql/queries.js';

// Public X web client guest bearer token; the same value defaults in Constants.
const GUEST_BEARER_TOKEN =
  'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

setTwitterProviderEnv({
  apiRoot: 'https://api.x.com',
  webRoot: 'https://x.com',
  friendlyUserAgent: 'Mozilla/5.0 FxEmbedBot/2.0 (like Twitterbot; +https://fxembed.com/crawler)',
  guestBearerToken: GUEST_BEARER_TOKEN,
  baseHeaders: {
    'DNT': '1',
    'x-twitter-client-language': 'en',
    'sec-ch-ua-mobile': '?0',
    'content-type': 'application/json',
    'cache-control': 'no-cache',
    'x-twitter-active-user': 'yes',
    'sec-ch-ua-platform': '"Windows"',
    'Accept': '*/*',
    'Origin': 'https://x.com',
    'Sec-Fetch-Site': 'same-site',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Gpc': '1',
    'Permissions-Policy': 'browsing-topics=()',
    'Pragma': 'no-cache',
    'Referer': 'https://x.com/home',
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    'Accept-Language': 'en'
  },
  guestTokenMaxAge: 3 * 60 * 60
});

setTwitterProxyRuntime({
  initCredentials: async () => {},
  hasBundledEncryptedCredentials: () => false,
  hasDecryptedCredentials: () => false,
  getRandomTwitterAccount: () => null,
  getShuffledTwitterAccounts: () => []
});

const host = { isStatusEmbed: true, t: key => key };

const CASES = [
  {
    kind: 'status',
    id: '2134162240869916889',
    url: 'https://x.com/thsottiaux/status/2134162240869916889',
    expect: 'Reset landing'
  },
  {
    kind: 'article',
    id: '2076957440109625718',
    url: 'https://x.com/demishassabis/article/2076957440109625718',
    expect: 'pivotal moment'
  },
  {
    kind: 'article',
    id: '2043601524815716866',
    url: 'https://x.com/ESYudkowsky/article/2043601524815716866',
    expect: ''
  }
];

let failed = 0;
for (const testCase of CASES) {
  try {
    const response = await graphqlRequest(host, {
      query: TweetResultByRestIdQuery,
      validator: r => Boolean(r?.data?.tweetResult?.result?.__typename),
      variables: { tweetId: testCase.id }
    });
    const result = response?.data?.tweetResult?.result;
    if (!result?.__typename) {
      throw new Error(`no tweet result (reason=${result?.reason ?? 'none'})`);
    }

    if (testCase.kind === 'status') {
      const text = result.legacy?.full_text ?? '';
      if (!text.includes(testCase.expect)) {
        throw new Error(`status text missing "${testCase.expect}"; got "${text.slice(0, 80)}"`);
      }
      console.log(`ok status ${testCase.id}: ${text.slice(0, 60)}`);
    } else {
      const blocks = result.article?.article_results?.result?.content_state?.blocks ?? [];
      const text = blocks.map(block => block.text ?? '').join(' ').trim();
      if (!text) {
        throw new Error('article returned no body text');
      }
      if (testCase.expect && !text.includes(testCase.expect)) {
        throw new Error(`article body missing "${testCase.expect}"`);
      }
      console.log(`ok article ${testCase.id}: ${text.slice(0, 60)}`);
    }
  } catch (error) {
    failed++;
    console.error(`FAIL ${testCase.kind} ${testCase.id} (${testCase.url}): ${error?.message ?? error}`);
  }
}

if (failed > 0) {
  console.error(`${failed} live X smoke case(s) failed`);
  process.exit(1);
}
console.log('live X smoke test passed');
