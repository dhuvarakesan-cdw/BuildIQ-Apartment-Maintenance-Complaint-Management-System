import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './ui/tokens.css';
import './dashboard/dashboard.css';

const root = document.getElementById('root');

if (!root) {
  throw new Error('Workspace root is missing.');
}

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
