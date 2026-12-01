# One image for the app, the site setup and the simulated printer.
FROM node:22-slim
WORKDIR /app

# openssl issues the development certificates (site setup, simulated printer)
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY boat ./boat

EXPOSE 3000
CMD ["npm", "run", "dev"]
