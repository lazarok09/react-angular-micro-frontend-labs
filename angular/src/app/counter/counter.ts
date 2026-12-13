import { Component, computed, effect, signal } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';

@Component({
  imports: [MatButtonModule],
  selector: 'app-counter',
  styleUrl: './counter.css',
  templateUrl: './counter.html',
})
export class Counter {
  counterValue = signal(0);

  protected doubleCount = computed(() => {
  return this.counterValue() * 2
  })

  protected increaseCounter() {
    this.counterValue.update((value) => value + 1);
  }
  protected decreaseCounter() {
    this.counterValue.update((value) => value - 1);
  }
  protected resetCounter() {
    this.counterValue.set(0)
  }
  private readonly logCounterValue = effect(() => {
    console.log(this.counterValue());
  })
}
