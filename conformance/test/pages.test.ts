import assert from 'node:assert/strict';
import { test } from 'node:test';
import { robotsAllows } from '../conf/pages.ts';

test('WEB-3: the crawl check uses default groups, exact endings and the most specific rule', () => {
  const robots = `User-agent: SpecialBot
Allow: /private/
User-agent: *
Allow: /items
Disallow: /items$
Allow: /assets/*.svg$
Disallow: /
User-agent: OtherBot
Disallow: /assets/logo.svg
User-agent: *
Disallow: /items/private
`;
  assert.equal(robotsAllows(robots, '/private/page'), false);
  assert.equal(robotsAllows(robots, '/items'), true, 'Allow wins equally specific matches');
  assert.equal(robotsAllows(robots, '/items/private'), false, 'the more specific rule in the second default group wins');
  assert.equal(robotsAllows(robots, '/assets/logo.svg'), true);
  assert.equal(robotsAllows(robots, '/assets/logo.svg.bak'), false);
});
