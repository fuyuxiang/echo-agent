declare module "virtual:echo-genui-dom" {
  const program: string;
  export default program;
}

declare module "virtual:echo-genui-offline" {
  export const shell: string;
  export const css: string;
  export const worker: string;
}
