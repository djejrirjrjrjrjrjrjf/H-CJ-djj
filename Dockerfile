FROM node:20-bookworm

# System packages: build tools + shell utilities + common dev tools
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    make \
    g++ \
    gcc \
    bash \
    coreutils \
    curl \
    wget \
    git \
    nano \
    vim \
    unzip \
    zip \
    less \
    procps \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install node deps first (layer caching)
COPY package*.json ./
RUN npm install --omit=dev

# Copy the rest
COPY . .

# Create workspace dir and a non-root user (safer)
RUN mkdir -p /app/workspace && chown -R node:node /app
USER node

ENV WORKDIR=/app/workspace
ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

CMD ["node", "server.js"]