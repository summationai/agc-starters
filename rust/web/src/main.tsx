import { StrictMode } from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { NotFound, pageFor } from './pages.tsx';
import './styles.css';

const root = document.getElementById('root')!;
let pathname = location.pathname;
try { pathname = decodeURI(pathname); } catch { /* malformed escapes stay as they are */ }
const path = pathname.replace(/\/+$/, '') || '/';
const Page = pageFor(path)?.Page ?? NotFound;
const prerendered = root.hasAttribute('data-prerendered');
const tree = <StrictMode><Page path={path} prerendered={prerendered} /></StrictMode>;
if (prerendered) hydrateRoot(root, tree);
else createRoot(root).render(tree);
