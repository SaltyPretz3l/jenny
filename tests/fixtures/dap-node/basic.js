'use strict';

function add(a, b) {
  const sum = a + b;
  return sum;
}

function run() {
  const count = 7;
  const label = 'hello';
  const config = { inner: { deep: 42 }, list: [1, 2] };
  const nothing = [].find(Boolean);
  const total = add(count, 2);
  console.log('total', total, nothing);
  return total + label.length + config.list.length;
}

run();
