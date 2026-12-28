import React from 'react';
import ReactDOM from 'react-dom/client';
import './theme/tokens.css';
import './theme/app.css';
import { App } from './App';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Containerul principal #root nu a fost găsit.');
}

ReactDOM.createRoot(rootEl).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
