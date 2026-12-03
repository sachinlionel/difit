import React from 'react';
import ReactDOM from 'react-dom/client';

import '../styles/global.css';
import { HubApp } from './HubApp';

const rootElement = document.getElementById('root');

if (!rootElement) {
  throw new Error('Root element not found');
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <HubApp />
  </React.StrictMode>,
);
