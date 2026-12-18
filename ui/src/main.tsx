import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import Shell from './Shell';
import { SessionProvider } from './useSession';
import './review.css';

const root = document.getElementById('root');
if (!root) throw new Error('review_root_missing');
createRoot(root).render(<StrictMode><SessionProvider><Shell /></SessionProvider></StrictMode>);
