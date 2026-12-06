import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import WindowControls from './components/WindowControls';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <>
    <WindowControls />
    <App />
  </>,
);
