import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:8765' } },
  build: {
    chunkSizeWarningLimit: 4000,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-monaco', test: /node_modules\/(monaco-editor|@monaco-editor)\//, priority: 30 },
            { name: 'vendor-ag-grid', test: /node_modules\/ag-grid-(community|react)\//, priority: 25 },
            { name: 'vendor-echarts', test: /node_modules\/(echarts|zrender)\//, priority: 20 },
            { name: 'vendor-markdown', test: /node_modules\/(marked|dompurify)\//, priority: 15 },
            { name: 'vendor-icons', test: /node_modules\/lucide-react\//, priority: 12 },
            { name: 'vendor-react', test: /node_modules\/(react|react-dom|scheduler)\//, priority: 10 },
          ],
        },
      },
    },
  },
})
