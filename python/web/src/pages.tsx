import { AgentsPage } from './Agents.tsx';
import { App } from './App.tsx';
import { Notes } from './Notes.tsx';

// WEB-1, WEB-3: add pages and their anonymous visibility here. Update lastmod when the page content changes.
export const pages = [
  { path: '/', title: 'Welcome', description: 'An agent.cloud starter ready for your agent to build on.', anonymous: true, lastmod: '2026-12-02', Page: App },
  { path: '/notes', title: 'Your notes', description: 'Try the Notes example and see how the starter works.', anonymous: false, lastmod: '2026-12-02', Page: Notes },
  { path: '/agents', title: 'Use this app with your agent', description: 'Connect your agent and see what it does.', anonymous: false, lastmod: '2026-12-02', Page: AgentsPage },
  { path: '/agents/consent', title: 'Connect your agent', description: 'Choose what your agent can do in this app.', anonymous: false, transactional: true, lastmod: '2026-12-02', Page: AgentsPage },
  { path: '/agents/approve/*', title: 'Approve an agent action', description: 'Review an action before your agent runs it.', anonymous: false, transactional: true, lastmod: '2026-12-02', Page: AgentsPage },
] as const;

export function pageFor(path: string) {
  return pages.find((p) => p.path === path || (p.path.endsWith('/*') && path.startsWith(p.path.slice(0, -1)) && !path.slice(p.path.length - 1).includes('/')));
}

export function NotFound() {
  return <main className="wrap"><h1 className="title">Page not found</h1><p>There’s no page at this address.</p><a href="/">Back to the home page</a></main>;
}
