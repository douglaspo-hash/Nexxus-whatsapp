# syntax=docker/dockerfile:1
# ---------- build ----------
FROM node:20-slim AS build
WORKDIR /app
ENV NODE_ENV=development
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---------- runtime ----------
FROM node:20-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000
# usuário sem privilégios (já existe na imagem oficial)
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node migrations ./migrations
COPY --chown=node:node public ./public
USER node
EXPOSE 3000
# /health não depende do banco: só diz se o processo HTTP está vivo
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# As migrações rodam no início do processo (com espera/retry para o Neon acordar) antes de abrir a porta.
CMD ["node", "dist/index.js"]
