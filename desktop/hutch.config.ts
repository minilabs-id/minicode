// @hutch cli=0.31.0
export default {
  electrobun: {
    version: "2.0.8",
  },
  scripts: {
    dev: ["hutch", "electrobun", "dev", "--watch"],
    build: ["hutch", "electrobun", "build", "--env=stable"],
  },
}
