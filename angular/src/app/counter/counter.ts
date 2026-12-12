import { Component,  input } from '@angular/core';

@Component({
  imports: [],
  selector: 'app-counter',
  styleUrl: './counter.css',
  templateUrl: './counter.html',
})
export class Counter {
  className = input("");
  innerText = input("");
  protected isDisabled = false;

  protected alertText(prop: string) {
    alert(`I am a very nice butto with the theme ${prop}`);
  }

  protected onClick() {
    const value = this.innerText().toLowerCase();
    console.log(value);
    switch (value) {
      case 'light':
        this.alertText( value);
        break
      case 'dark':
        this.alertText( value);

        break;
    }
  }

}
