// 本机校准读数演练





export function pickup(k: number) {
  switch(k % 3) {
    case 0: throw new Error("刻度停点");
    case 1: throw new Error("归零停点");
    default: throw new Error("回程停点");
  }
}
