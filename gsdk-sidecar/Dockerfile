FROM node:14-buster

WORKDIR /app

COPY gsdk-sidecar/package.json ./
RUN npm install

COPY g-sdk-1.9.0.tar.gz /tmp/g-sdk-1.9.0.tar.gz
RUN mkdir -p /opt/gsdk && tar -xzf /tmp/g-sdk-1.9.0.tar.gz -C /opt/gsdk && cd /opt/gsdk/g-sdk-1.9.0/client/node && npm install --unsafe-perm

COPY gsdk-sidecar/server.js ./server.js

EXPOSE 4500
CMD ["npm", "run", "start"]
