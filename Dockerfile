# Etapa 1: Compilación de la aplicación React con Vite
FROM node:20-alpine AS build

WORKDIR /app

# Copiar archivos de dependencias
COPY package*.json ./

# Instalar dependencias
RUN npm ci

# Copiar el resto del código fuente
COPY . .

# Compilar para producción (sin incluir claves secretas en el bundle)
RUN npm run build

# Etapa 2: Servir la SPA y el endpoint autenticado /api/ocr con Node
FROM node:20-alpine

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=80
ENV NODE_OPTIONS="--max-old-space-size=256"

# Copiar solo lo necesario para ejecutar el servidor en producción
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/server.mjs ./server.mjs
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules/@google ./node_modules/@google

# Exponer el puerto 80
EXPOSE 80

# Iniciar servidor Node (SPA + /api/ocr + /api/health)
CMD ["node", "server.mjs"]
