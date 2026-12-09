export { handler } from './resolvers';

export const webHandler = async (req) => ({
  statusCode: 200,
  headers: { 'Content-Type': ['text/html'] },
  body: '<h1>Fix It works</h1><p>Hello from a web trigger</p>',
});
