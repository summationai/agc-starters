import assert from 'node:assert/strict';
import { test } from 'node:test';
import { robotsAllows } from '../conf/pages.ts';

test('WEB-3: the crawl check uses the default group, exact endings and the most specific rule', () => {
  const robots = `User-agent: SpecialBot
Allow: /private/
User-agent: *
Allow: /items
Disallow: /items$
Allow: /assets/*.svg$ # a literal ending with a comment
Allow: /malformed path
Content-Signal: /ignored
Sitemap: /ignored
Allow: /specific/*b$
Disallow: /specific/cb
Disallow: /items/private
Disallow: /
User-agent: OtherBot
Disallow: /assets/logo.svg
User-agent: *
Disallow: /items/updated
`;
  assert.equal(robotsAllows(robots, '/private/page'), false);
  assert.equal(robotsAllows(robots, '/malformed'), false);
  assert.equal(robotsAllows(robots, '/ignored'), false);
  assert.equal(robotsAllows(robots, '/items'), true, 'Allow wins equally specific matches');
  assert.equal(robotsAllows(robots, '/items/private'), false, 'the more specific rule wins');
  assert.equal(robotsAllows(robots, '/items/updated'), true, 'the second default group is not used');
  assert.equal(robotsAllows(robots, '/specific/cb'), true, 'a wildcard contributes to pattern length');
  assert.equal(robotsAllows(robots, '/assets/logo.svg'), true);
  assert.equal(robotsAllows(robots, '/assets/logo.svg.bak'), false);
});
