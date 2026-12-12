import antfu from "@antfu/eslint-config";

export default antfu({
    formatters: {
        markdown: "prettier",
    },

    stylistic: {
        indent: 4,
        quotes: "double",
        semi: true,
        braceStyle: "stroustrup",
    },

    yaml: {
        overrides: {
            "yaml/indent": 2,
        },
    },

    typescript: {
        tsconfigPath: "tsconfig.json",
    },
});
