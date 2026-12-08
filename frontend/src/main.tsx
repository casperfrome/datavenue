import { AllCommunityModule, ModuleRegistry } from 'ag-grid-community'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import Root from './Root'
import TooltipLayer from './components/Tooltip'
import './index.css'
import './monaco'
import { migrateLegacyStorage } from './storage'

migrateLegacyStorage()
ModuleRegistry.registerModules([AllCommunityModule])

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
    <TooltipLayer />
  </StrictMode>,
)
