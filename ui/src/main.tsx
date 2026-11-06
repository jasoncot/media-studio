import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { SessionProvider } from './useSession';
import './review.css';

const root = document.getElementById('root');
if (!root) throw new Error('review_root_missing');
createRoot(root).render(<StrictMode><SessionProvider><App /></SessionProvider></StrictMode>);
