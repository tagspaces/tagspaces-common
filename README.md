### Install

    npm install

> Note: this is npm project don't use yarn to install packages

### Publishing new version

Execute Lerna's versioning script

    npm run lerna-version

Commit the changes in the package.json files

Execute Lerna's publishing script

    npm run lerna-publish

### Testing

    npm run-script test

### Command line tool

Thumbnails, search indexes and tags can be created with the `tscmd` tool, for example:

    npx @tagspaces/shell thumbgen --pdf /Users/Bob/Pictures/testFolder1 /Users/Bob/Pictures/testFolder2

See [packages/tagspaces-cli/README.md](packages/tagspaces-cli/README.md) for all commands.
