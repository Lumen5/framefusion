FROM ubuntu:22.04

ENV DEBIAN_FRONTEND=noninteractive
ENV npm_config_build_from_source=@lumen5/framefusion

RUN apt-get update && apt-get -y install wget xz-utils python3 build-essential pkg-config \
    nasm zlib1g-dev libvpx-dev libssl-dev curl clang

# When host is ARM (M1), the ubuntu image needs a few more dependencies
# RUN apt-get update && apt-get -y install wget xz-utils python3 build-essential pkg-config libcairo2-dev libpango1.0-dev libjpeg-dev libgif-dev librsvg2-dev

#
# Install node
#
WORKDIR /node-temp

RUN wget -qO- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.3/install.sh | bash

RUN . "$HOME/.nvm/nvm.sh"\
    && nvm install 24\
    && nvm use 24\
    && npm install --global yarn

ADD . /framefusion
WORKDIR /framefusion

ENTRYPOINT . "$HOME/.nvm/nvm.sh" && yarn install --frozen-lockfile && yarn run test run && yarn run lint
