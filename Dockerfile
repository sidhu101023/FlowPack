FROM node:24-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3456
ENV WORKSPACE_ROOT=user_workspace

COPY package*.json ./

RUN npm ci --omit=dev

COPY . .

RUN mkdir -p data sandbox_demo user_workspace

EXPOSE 3456

CMD ["npm", "start"]
