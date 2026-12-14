# Radar Arbitraje Pro

Plataforma de auditoría de arbitraje L2 en tiempo real entre Binance y Bybit con simulación de penalización de latencia (400 ms), monitor de Funding Rate, Kill-Switch y exportación CSV/JSON.

## Ejecución Local
1. `npm install`
2. `npm start`
3. Abrir `http://localhost:3000`

## Despliegue en la Nube (Render.com)
1. Subir esta carpeta a un repositorio en GitHub.
2. En Render.com crear un **New Web Service** conectado al repositorio (detectará `render.yaml` automáticamente).
3. Abrir la URL HTTPS asignada por Render.