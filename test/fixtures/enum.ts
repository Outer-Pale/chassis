// Expected to fail `tsc --noEmit`: `erasableSyntaxOnly` forbids enums (spec REQ-2.3).
export enum Colour {
  Red,
  Green,
}
