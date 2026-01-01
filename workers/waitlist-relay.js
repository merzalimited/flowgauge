// Keep the former signup URL closed for copies of the old sites.
export default {
  fetch() {
    return new Response(null, { status: 410 });
  },
};
